import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { z } from "zod";
import type { ModelAccess } from "@corvo/qa-engine";
import { loadPiPriceCatalog } from "@corvo/qa-agents";
import { modelIdSchema } from "@corvo/qa-engine/model-settings";
import { AttemptLedger, BudgetError, resolveTariffs, type tariffs } from "./ledger";
import { inputBound } from "./input-bound";
import { StreamingUsage, usageCost, type Route } from "./usage";

type Access = Extract<ModelAccess, { mode: "env" }>;
const MAX_BYTES = 32 * 1024 * 1024;
class RequestError extends Error {}
async function bounded(stream: AsyncIterable<Uint8Array>, touch?: () => void) {
  let length = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    touch?.();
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
  if (!URL.canParse(address))
    throw new Error("Invalid budget upstream URL: use HTTPS, or HTTP on loopback only");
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
    throw new Error("Invalid budget upstream URL: use HTTPS, or HTTP on loopback only");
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
    "context_management",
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
  if (
    body.context_management !== undefined &&
    !z
      .strictObject({
        edits: z.array(
          z.object({ type: z.enum(["clear_thinking_20251015", "clear_tool_uses_20250919"]) })
        ),
      })
      .safeParse(body.context_management).success
  )
    throw new RequestError("Only clearing context edits are supported");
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
  signal: AbortSignal,
  touch: () => void
) {
  if (!response.body) throw new Error("Missing provider body");
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    const text = await bounded(response.body, touch);
    const body = JSON.parse(text);
    if (body.usage) settle(body.usage);
    res.setHeader("content-type", "application/json");
    res.end(text);
    return;
  }
  res.setHeader("content-type", "text/event-stream");
  const state = new StreamingUsage(route);
  let pending = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    touch();
    pending += decoder.decode(chunk, { stream: true });
    if (pending.length > MAX_BYTES) throw new Error("Oversized provider event");
    const blocks = pending.split(/\r?\n\r?\n/);
    pending = blocks.pop()!;
    for (const block of blocks) {
      state.event(block);
      const usage = state.usage();
      if (usage) settle(usage);
    }
    if (!res.destroyed && !res.write(chunk)) {
      await once(res, "drain", {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      }).catch(() => res.destroy());
    }
  }
  res.end();
}

export async function prepareBudgetRoutes(
  prices: ReturnType<typeof tariffs>,
  sources: Access[],
  models?: Array<Set<string | undefined>>
) {
  const catalogs = new Map<string, ReturnType<typeof loadPiPriceCatalog>>();
  return Promise.all(
    sources.map(async (access, i) => {
      const source = upstream(access);
      const entries = prices.filter(
        (p) => p.provider === source.provider && (!models || models[i]?.has(p.model))
      );
      let catalog;
      if (entries.some((p) => "pricing" in p)) {
        const key = JSON.stringify([source.base, source.headers.authorization]);
        let pending = catalogs.get(key);
        if (!pending) {
          pending = loadPiPriceCatalog(access);
          catalogs.set(key, pending);
        }
        catalog = await pending;
      }
      return { ...source, prices: resolveTariffs(entries, catalog) };
    })
  );
}
export async function startBudgetProxy(
  limit: number,
  prices: ReturnType<typeof tariffs>,
  sources: Access[]
) {
  return openBudgetProxy(limit, await prepareBudgetRoutes(prices, sources));
}
export async function openBudgetProxy(
  limit: number,
  routes: Awaited<ReturnType<typeof prepareBudgetRoutes>>,
  onDenied?: (message: string) => void
) {
  const ledger = new AttemptLedger(limit);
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
        `Missing or ambiguous price for model ${modelIdSchema.safeParse(body.model).success ? body.model : "(invalid)"}. Configure QA_BUDGET_PRICES.`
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
    body[field] = Math.min(requested, price.max_output_tokens);
    let bound;
    try {
      bound = inputBound(body, price.max_image_tokens);
    } catch (error) {
      throw new RequestError(error instanceof Error ? error.message : "Unsupported input");
    }
    if (bound > price.max_input_tokens)
      throw new RequestError(
        "Request input upper bound exceeds max_input_tokens; verify the configured model limit"
      );
    const thinking = z
      .object({ type: z.literal("enabled"), budget_tokens: z.number().int().nonnegative() })
      .safeParse(body.thinking);
    if (
      body.thinking &&
      typeof body.thinking === "object" &&
      "type" in body.thinking &&
      body.thinking.type === "enabled" &&
      !thinking.success
    )
      throw new RequestError("Invalid thinking.budget_tokens");
    const minimum = thinking.success ? thinking.data.budget_tokens + 1 : 1;
    const disconnected = new AbortController();
    const idle = new AbortController();
    let admitted = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    const touch = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), 300_000);
    };
    const onClose = () => {
      if (!admitted) disconnected.abort();
      else if (!res.writableEnded) cancelTimer = setTimeout(() => disconnected.abort(), 1000);
    };
    res.once("close", onClose);
    let reservation: Awaited<ReturnType<AttemptLedger["reserve"]>> | undefined;
    try {
      const signal = AbortSignal.any([disconnected.signal, lifetime.signal, idle.signal]);
      const wait = AbortSignal.timeout(10_000);
      try {
        reservation = await ledger.reserve(
          price,
          requested,
          bound,
          minimum,
          AbortSignal.any([signal, wait])
        );
      } catch (error) {
        if (wait.aborted && !signal.aborted) {
          res
            .writeHead(503, { "retry-after": "1" })
            .end("Timed out waiting for budget reservations");
          return;
        }
        throw error;
      }
      if (signal.aborted || performance.now() >= expiresAt) {
        reservation.settle(0n);
        signal.throwIfAborted();
        throw new RequestError("Attempt budget credential expired");
      }
      admitted = true;
      body[field] = reservation.allowed;
      touch();
      const headers = { ...source.headers };
      if (route === "messages" && typeof req.headers["anthropic-beta"] === "string") {
        const beta = req.headers["anthropic-beta"]
          .split(",")
          .map((s) => s.trim())
          .filter((s) =>
            /^(?:interleaved-thinking|context-management|fine-grained-tool-streaming|prompt-caching|claude-code|effort|structured-outputs|adaptive-thinking)-\d{4}-\d{2}-\d{2}$/.test(
              s
            )
          );
        if (beta.length) headers["anthropic-beta"] = beta.join(",");
      }
      const response = await fetch(
        source.base + (route === "messages" ? "/v1/messages" : "/" + route),
        {
          method: "POST",
          headers,
          redirect: "error",
          body: JSON.stringify(body),
          signal,
        }
      );
      // Only successful, non-streaming responses can attest to the final billed amount.
      // Stream headers precede generation and cannot attest to the final charge.
      const header = response.headers.get("x-litellm-response-cost");
      if (
        response.ok &&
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
        const rejected = [400, 401, 404, 429, 529].includes(response.status);
        if (rejected) reservation.settle(0n);
        const error = response.body ? await bounded(response.body, touch) : "";
        const retry = response.headers.get("retry-after");
        if (retry) res.setHeader("retry-after", retry);
        // Only disclose a known capability error to allow image fallback. Never echo provider diagnostics.
        if (
          [400, 415, 422].includes(response.status) &&
          /(?:unsupported.{0,24}image|image.{0,24}(?:unsupported|not supported))/i.test(error)
        ) {
          res
            .writeHead(response.status, { "content-type": "application/json" })
            .end(JSON.stringify({ error: { message: "Unsupported images" } }));
          return;
        }
        res
          .writeHead(response.status, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: "Upstream rejected model request" } }));
        return;
      }
      await relay(
        response,
        res,
        route,
        (usage) => reservation!.settle(usageCost(route, usage, price)),
        signal,
        touch
      );
    } finally {
      reservation?.unknown();
      clearTimeout(idleTimer);
      clearTimeout(cancelTimer);
      res.off("close", onClose);
    }
  }
  const server = createServer((req, res) => {
    const work = handle(req, res)
      .catch((error: unknown) => {
        if (error instanceof BudgetError) onDenied?.(error.message);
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
          ? {
              OPENAI_API_KEY: token,
              OPENAI_BASE_URL: base + "/v1",
              QA_BUDGET_PROXY_URL: base + "/v1",
            }
          : { ANTHROPIC_API_KEY: token, ANTHROPIC_BASE_URL: base, QA_BUDGET_PROXY_URL: base },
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
