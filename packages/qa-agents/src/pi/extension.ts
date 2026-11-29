import { readFileSync, writeSync } from "node:fs";
import { z } from "zod";

interface PiApi {
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute(id: string, args: object, signal?: AbortSignal): Promise<unknown>;
  }): void;
  on(event: "session_start", handler: () => Promise<void>): void;
  on(event: "before_agent_start", handler: () => { systemPrompt: string }): void;
  on(
    event: "tool_call",
    handler: (event: { toolName: string }) => { block: true; reason: string } | undefined
  ): void;
  on(
    event: "after_provider_response",
    handler: (event: { status: number; headers: Record<string, string> }) => void
  ): void;
}
export async function qaPiExtension(
  pi: PiApi,
  config: { system: string; toolMode?: "none"; mcp: { url: string; token: string } },
  emit: (record: object) => void,
  z: typeof import("zod").z
) {
  const MAX_BYTES = 8 * 1024 * 1024;
  const objectSchema = z.record(z.string(), z.unknown());
  const envelopeSchema = z.union([
    z.object({
      jsonrpc: z.literal("2.0"),
      id: z.union([z.number().int(), z.string(), z.null()]),
      result: objectSchema,
      error: z.never().optional(),
    }),
    z.object({
      jsonrpc: z.literal("2.0"),
      id: z.union([z.number().int(), z.string(), z.null()]),
      error: z.object({
        code: z.number().int(),
        message: z.string(),
        data: z.unknown().optional(),
      }),
      result: z.never().optional(),
    }),
    z.object({
      jsonrpc: z.literal("2.0"),
      method: z.string(),
      params: objectSchema.optional(),
      id: z.never().optional(),
      result: z.never().optional(),
      error: z.never().optional(),
    }),
  ]);
  const initializedSchema = z.object({ protocolVersion: z.string().min(1) });
  const toolSchema = z.object({
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,127}$/),
    description: z.string().optional(),
    inputSchema: z.object({ type: z.literal("object") }).catchall(z.unknown()),
  });
  const listSchema = z.object({
    tools: z.array(toolSchema).max(256),
    nextCursor: z.string().min(1).optional(),
  });
  const callSchema = z.object({
    content: z.array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({
          type: z.literal("image"),
          data: z.string(),
          mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
        }),
      ])
    ),
    isError: z.boolean().optional(),
  });

  async function connectQa(config: { url: string; token: string }, signal?: AbortSignal) {
    const endpoint = new URL(config.url);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password)
      throw new Error("Invalid QA MCP endpoint");
    let session: string | undefined;
    let protocol = "2025-03-26";
    let sequence = 0;
    async function request(
      method: string,
      params: object,
      abort?: AbortSignal,
      notification = false
    ): Promise<Record<string, unknown>> {
      const id = ++sequence;
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(abort ? [abort] : [])]),
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${config.token}`,
          "mcp-protocol-version": protocol,
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...(notification ? {} : { id }), method, params }),
      });
      if (!response.ok) throw new Error("QA MCP request failed");
      session = response.headers.get("mcp-session-id") ?? session;
      if (notification) {
        await response.body?.cancel();
        return {};
      }
      if (!response.body) throw new Error("Empty QA MCP response");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let size = 0;
      const sse = response.headers.get("content-type")?.includes("text/event-stream");
      function result(value: unknown) {
        const record = envelopeSchema.parse(value);
        if (record.id !== id) return;
        if (record.error || !record.result) throw new Error("Invalid QA MCP result");
        return record.result;
      }
      try {
        for (;;) {
          const { done, value } = await reader.read();
          size += value?.length ?? 0;
          if (size > MAX_BYTES) throw new Error("QA MCP response too large");
          buffer += decoder.decode(value, { stream: !done });
          if (sse) {
            buffer = buffer.replaceAll("\r\n", "\n");
            let boundary;
            while ((boundary = buffer.indexOf("\n\n")) >= 0) {
              const event = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              const data = event
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trimStart())
                .join("\n");
              if (data) {
                const found = result(JSON.parse(data));
                if (found) return found;
              }
            }
          }
          if (done) break;
        }
        if (!sse) {
          const found = result(JSON.parse(buffer));
          if (found) return found;
        }
        throw new Error("Missing QA MCP result");
      } finally {
        await reader.cancel();
      }
    }
    const initialized = await request(
      "initialize",
      {
        protocolVersion: protocol,
        capabilities: {},
        clientInfo: { name: "open-qa-pi", version: "1" },
      },
      signal
    );
    protocol = initializedSchema.parse(initialized).protocolVersion;
    await request("notifications/initialized", {}, signal, true);
    const tools: ReturnType<typeof toolSchema.parse>[] = [];
    let cursor: string | undefined;
    let pages = 0;
    const cursors = new Set<string>();
    do {
      if (++pages > 32) throw new Error("QA MCP tool list exceeds limits");
      const page = listSchema.parse(await request("tools/list", cursor ? { cursor } : {}, signal));
      for (const tool of page.tools) {
        if (tools.some((entry) => entry.name === tool.name))
          throw new Error("Invalid QA MCP tool definition");
        tools.push(tool);
      }
      if (tools.length > 256 || (page.nextCursor && cursors.has(page.nextCursor)))
        throw new Error("QA MCP tool list exceeds limits");
      cursor = page.nextCursor;
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return {
      tools,
      async call(name: string, args: object, abort?: AbortSignal) {
        if (!tools.some((tool) => tool.name === name)) throw new Error("Unknown QA MCP tool");
        const response = callSchema.parse(
          await request("tools/call", { name, arguments: args }, abort)
        );
        return { content: response.content, isError: response.isError ?? false, details: {} };
      },
    };
  }

  const allowed = new Set<string>();
  const audit = () => {
    if (pi.getActiveTools().some((name) => !allowed.has(name)))
      throw new Error("Pi exposed tools outside QA");
  };
  try {
    if (config.toolMode !== "none") {
      const client = await connectQa(config.mcp);
      for (const tool of client.tools) {
        const name = `mcp__qa__${tool.name}`;
        allowed.add(name);
        pi.registerTool({
          name,
          label: name,
          description: tool.description ?? tool.name,
          parameters: tool.inputSchema,
          execute: async (_id, args, signal) => client.call(tool.name, args, signal),
        });
      }
    }
  } catch {
    emit({ type: "qa_error", message: "QA Pi tool initialization failed" });
    return;
  }
  pi.on("session_start", async () => {
    pi.setActiveTools([...allowed]);
    audit();
    emit({ type: "qa_ready", tools: [...allowed] });
  });
  pi.on("before_agent_start", () => {
    audit();
    return { systemPrompt: config.system };
  });
  pi.on("tool_call", (event) =>
    allowed.has(event.toolName)
      ? undefined
      : { block: true, reason: "Only QA MCP tools are allowed" }
  );
  pi.on("after_provider_response", (event) => {
    if (event.status < 200 || event.status >= 300) return;
    const modelId = event.headers["x-litellm-model-id"]?.trim();
    const raw = event.headers["x-litellm-response-cost"];
    const costUsd = Number(raw);
    emit({
      type: "qa_provider_response",
      ...(modelId ? { modelId } : {}),
      ...(raw?.trim() && Number.isFinite(costUsd) && costUsd >= 0 ? { costUsd } : {}),
    });
  });
}

export default function extension(pi: PiApi) {
  return qaPiExtension(
    pi,
    JSON.parse(readFileSync(process.env.OPEN_QA_PI_CONFIG!, "utf8")),
    (record) => {
      writeSync(1, JSON.stringify(record) + "\n");
    },
    z
  );
}
