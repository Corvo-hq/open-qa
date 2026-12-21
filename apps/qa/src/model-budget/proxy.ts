import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { z } from "zod";
import type { ModelAccess } from "@corvo/qa-engine";
import { AttemptLedger, BudgetError, resolveTariffs, type tariffs } from "./ledger";
import { StreamingUsage, usageCost, type Route } from "./usage";

type Access = Extract<ModelAccess, { mode: "env" }>;
const MAX_BYTES = 32 * 1024 * 1024;
class RequestError extends Error {}
async function bounded(stream: AsyncIterable<Uint8Array>) {
  let length = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > MAX_BYTES) throw new RequestError("Model payload exceeds proxy size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function upstream(access: Access) {
  const openai = Boolean(access.env.OPENAI_API_KEY);
  const address = openai
    ? (access.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1")
    : (access.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com");
  if (!URL.canParse(address)) throw new Error("Invalid budget upstream URL");
  const base = new URL(address);
  if (
    !(
      base.protocol === "https:" ||
      (base.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname))
    ) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw new Error("Invalid budget upstream URL");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (openai) headers.authorization = "Bearer " + access.env.OPENAI_API_KEY;
  else if (access.env.ANTHROPIC_API_KEY) headers["x-api-key"] = access.env.ANTHROPIC_API_KEY;
  else if (access.env.ANTHROPIC_AUTH_TOKEN)
    headers.authorization = "Bearer " + access.env.ANTHROPIC_AUTH_TOKEN;
  else throw new Error("Budget proxy requires an explicit provider credential");
  if (!openai) headers["anthropic-version"] = "2023-06-01";
  return { provider: openai ? "openai" : "anthropic", base: base.href.replace(/\/$/, ""), headers };
}

// Whitelist token-only operations. In particular, hosted tools, priority tiers,
// multi-sample generation and background jobs have different billing contracts.
const common = ["model", "tools", "tool_choice", "temperature", "top_p", "stream", "metadata"];
const fields = {
  messages: [
    ...common,
    "messages",
    "max_tokens",
    "system",
    "thinking",
    "output_config",
    "stop_sequences",
    "top_k",
    "cache_control",
  ],
  responses: [
    ...common,
    "input",
    "instructions",
    "max_output_tokens",
    "reasoning",
    "text",
    "store",
    "include",
    "parallel_tool_calls",
    "prompt_cache_key",
    "truncation",
    "client_metadata",
  ],
  "chat/completions": [
    ...common,
    "messages",
    "max_tokens",
    "max_completion_tokens",
    "response_format",
    "reasoning_effort",
    "parallel_tool_calls",
    "stream_options",
    "store",
    "stop",
  ],
};
function validate(body: Record<string, unknown>, route: Route) {
  if (Object.keys(body).some((k) => !fields[route].includes(k)))
    throw new RequestError("Unsupported model parameter in hard budget mode");
  function clientTools(tools: unknown): boolean {
    if (!Array.isArray(tools)) return false;
    return tools.every((tool) => {
      if (!tool || typeof tool !== "object") return false;
      if (route === "messages") return tool.type === undefined || tool.type === "custom";
      if (route === "responses" && tool.type === "namespace") return clientTools(tool.tools);
      return tool.type === "function";
    });
  }
  if (
    (body.tools !== undefined && !clientTools(body.tools)) ||
    (route === "responses" &&
      Array.isArray(body.input) &&
      body.input.some((item) => item?.type === "additional_tools" && !clientTools(item.tools)))
  )
    throw new RequestError("Hard budget mode supports only client-side function tools");
  if (body.store !== undefined && body.store !== false)
    throw new RequestError("Persistent model responses are unsupported in hard budget mode");
  const serialized = JSON.stringify(body);
  if (/"(?:type|ttl)"\s*:\s*"(?:input_audio|audio|video|1h)"/.test(serialized))
    throw new RequestError("Unsupported billing mode");
  if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined)
    throw new RequestError("Ambiguous output limit");
}

async function relay(
  response: Response,
  res: ServerResponse,
  route: Route,
  settle: (usage: unknown) => void,
  signal: AbortSignal
) {
  if (!response.body) throw new Error("Missing provider body");
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    const text = await bounded(response.body);
    const body = JSON.parse(text);
    if (body.usage) settle(body.usage);
    if (
      body.stop_reason === "max_tokens" ||
      body.status === "incomplete" ||
      body.choices?.some((c: { finish_reason?: string }) => c.finish_reason === "length")
    )
      throw new RequestError("Model output truncated at its token limit");
    res.setHeader("content-type", "application/json");
    res.end(text);
    return;
  }
  res.setHeader("content-type", "text/event-stream");
  const state = new StreamingUsage(route);
  let pending = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > MAX_BYTES) throw new Error("Oversized provider event");
    const blocks = pending.split(/\r?\n\r?\n/);
    pending = blocks.pop()!;
    for (const block of blocks) {
      state.event(block);
      const usage = state.usage();
      if (usage) settle(usage);
      if (state.truncated) {
        if (!res.destroyed) res.destroy();
        continue;
      }
      if (!res.destroyed && !res.write(block + "\n\n")) {
        await once(res, "drain", {
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        }).catch(() => res.destroy());
      }
    }
  }
  res.end();
}

export async function startBudgetProxy(
  limit: number,
  prices: ReturnType<typeof tariffs>,
  sources: Access[]
) {
  const ledger = new AttemptLedger(limit);
  const routes = await Promise.all(
    sources.map(async (access) => {
      const source = upstream(access);
      return { ...source, prices: await resolveTariffs(prices, access, source.provider) };
    })
  );
  const token = randomBytes(32).toString("hex");
  const expiresAt = performance.now() + 60 * 60_000;
  const lifetime = new AbortController();
  const running = new Set<Promise<void>>();
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!(req.headers.authorization === "Bearer " + token || req.headers["x-api-key"] === token)) {
      res.writeHead(401).end();
      return;
    }
    const match = /^\/(\d+)\/v1\/(messages|responses|chat\/completions)(?:\?beta=true)?$/.exec(
      req.url ?? ""
    );
    const source = match && routes[Number(match[1])];
    const route = match?.[2] as Route;
    if (
      !source ||
      req.method !== "POST" ||
      (source.provider === "anthropic") !== (route === "messages")
    )
      throw new RequestError("Unsupported budget proxy route");
    const body = z.record(z.string(), z.unknown()).parse(JSON.parse(await bounded(req)));
    validate(body, route);
    const matches = source.prices.filter(
      (p) => p.provider === source.provider && p.model === body.model
    );
    if (matches.length !== 1)
      throw new RequestError(
        "Missing or ambiguous price for requested model. Configure QA_BUDGET_PRICES."
      );
    const price = matches[0]!;
    const field =
      route === "messages"
        ? "max_tokens"
        : route === "responses"
          ? "max_output_tokens"
          : body.max_tokens !== undefined
            ? "max_tokens"
            : "max_completion_tokens";
    const requested =
      body[field] === undefined
        ? price.max_output_tokens
        : z.number().int().positive().parse(body[field]);
    if (route === "chat/completions" && body.stream) body.stream_options = { include_usage: true };
    lifetime.signal.throwIfAborted();
    if (performance.now() >= expiresAt) throw new RequestError("Attempt budget credential expired");
    if (res.destroyed) return;
    const reservation = ledger.reserve(price, requested);
    body[field] = reservation.allowed;
    // Briefly drain final usage already in flight, then stop a disconnected client's generation.
    const disconnected = new AbortController();
    let cancelTimer: NodeJS.Timeout | undefined;
    const onClose = () => {
      if (!res.writableEnded) cancelTimer = setTimeout(() => disconnected.abort(), 1000);
    };
    res.once("close", onClose);
    try {
      const signal = AbortSignal.any([
        disconnected.signal,
        lifetime.signal,
        AbortSignal.timeout(300_000),
      ]);
      const response = await fetch(
        source.base + (route === "messages" ? "/v1/messages" : "/" + route),
        {
          method: "POST",
          headers: source.headers,
          redirect: "error",
          body: JSON.stringify(body),
          signal,
        }
      );
      // A non-streaming gateway can provide the final billed amount, including on an error.
      // Stream headers precede generation and cannot attest to the final charge.
      const header = response.headers.get("x-litellm-response-cost");
      if (
        header !== null &&
        !body.stream &&
        !response.headers.get("content-type")?.includes("text/event-stream")
      ) {
        const cost = Number(header);
        const nano = Math.ceil(cost * 1e9);
        if (header.trim() && Number.isSafeInteger(nano) && cost >= 0)
          reservation.settle(BigInt(nano));
      }
      if (!response.ok) {
        const error = response.body ? await bounded(response.body) : "";
        // Only disclose a known capability error to allow image fallback. Never echo provider diagnostics.
        if (
          [400, 415, 422].includes(response.status) &&
          /(?:unsupported.{0,24}image|image.{0,24}(?:unsupported|not supported))/i.test(error)
        )
          throw new RequestError("Unsupported images");
        throw new Error("Upstream rejected model request");
      }
      await relay(
        response,
        res,
        route,
        (usage) => reservation.settle(usageCost(route, usage, price)),
        signal
      );
    } finally {
      clearTimeout(cancelTimer);
      res.off("close", onClose);
    }
  }
  const server = createServer((req, res) => {
    const work = handle(req, res)
      .catch((error: unknown) => {
        if (res.headersSent || res.destroyed) return res.destroy();
        const status =
          error instanceof BudgetError ? 402 : error instanceof RequestError ? 400 : 502;
        res.writeHead(status, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              message:
                error instanceof BudgetError || error instanceof RequestError
                  ? error.message
                  : "Budget proxy could not complete request",
            },
          })
        );
      })
      .then(() => {});
    running.add(work);
    void work.finally(() => running.delete(work));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback listener");
  const access = routes.map((r, i): Access => {
    const base = `http://127.0.0.1:${address.port}/${i}`;
    return {
      mode: "env",
      env:
        r.provider === "openai"
          ? { OPENAI_API_KEY: token, OPENAI_BASE_URL: base + "/v1" }
          : { ANTHROPIC_API_KEY: token, ANTHROPIC_BASE_URL: base },
    };
  });
  return {
    access,
    ledger,
    async close() {
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      lifetime.abort();
      server.closeAllConnections();
      await stopped;
      await Promise.all(running);
    },
  };
}
