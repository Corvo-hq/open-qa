import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { runEventSchema, toolResultSchema, type JsonObject } from "@corvo/qa-engine/protocol";
import { HttpStageClient } from "../http-stage-client";
import { stageEnvironment } from "../stage-environment";

export const tools = [
  "view_list",
  "view_snapshot",
  "view_text",
  "view_screenshot",
  "step_done",
  "step_blocked",
  "web_goto",
  "web_back",
  "web_reload",
  "web_click",
  "web_fill",
  "web_press",
  "web_select",
  "web_scroll",
  "web_wait_for",
  "web_open_window",
];
const replySchema = z.object({
  result: z.object({
    content: z
      .array(
        z.discriminatedUnion("type", [
          z.object({ type: z.literal("text"), text: z.string() }),
          z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }),
        ])
      )
      .optional(),
    tools: z.array(z.object({ name: z.string() })).optional(),
  }),
});

export async function startTestStage(
  origin: string,
  options: { target?: "dev" | "prod"; command?: string[]; startupTimeoutMs?: number } = {}
) {
  const directory = await mkdtemp(join(tmpdir(), "qa-testbed-stage-"));
  const conductorToken = randomBytes(32).toString("hex");
  const actorTokens = {
    alice: randomBytes(32).toString("hex"),
    bob: randomBytes(32).toString("hex"),
  };
  const command = options.command ?? [
    process.execPath,
    "--import",
    import.meta.resolve("tsx"),
    fileURLToPath(import.meta.resolve("@corvo/qa-stage/cli")),
  ];
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("../stage-supervisor.mjs", import.meta.url)),
      JSON.stringify(command),
      "1000",
      "1000",
    ],
    {
      cwd: directory,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: {
        ...stageEnvironment(),
        QA_STAGE_CONFIG: JSON.stringify({
          host: "127.0.0.1",
          port: 0,
          dir: directory,
          conductorToken,
          actorTokens,
          page: {
            target: options.target ?? "dev",
            allowedOrigins: [origin],
            timeoutMs: 2000,
            permissions: { alice: tools, bob: tools },
          },
        }),
      },
    }
  );
  let diagnostics = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    // Keep enough context for startup failures, without retaining unbounded output.
    diagnostics = (diagnostics + chunk.toString()).slice(-4096);
  });
  const redactedDiagnostics = () => {
    let text = diagnostics;
    for (const token of [conductorToken, ...Object.values(actorTokens)]) {
      // A rolling buffer can begin in the middle of a token.
      text = text.replaceAll(token, "***");
      for (let size = token.length - 1; size > 0; size--) {
        if (text.startsWith(token.slice(-size))) {
          text = "***" + text.slice(size);
          break;
        }
      }
    }
    return text;
  };
  let pid: number | undefined;
  let endpoint: string | undefined;
  child.on("message", (message: unknown) => {
    const parsed = z
      .object({ pid: z.number(), endpoint: z.string().optional() })
      .safeParse(message);
    if (parsed.success) {
      pid = parsed.data.pid;
      endpoint ??= parsed.data.endpoint;
    }
  });
  let terminated = false;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      terminated = true;
      resolve();
    });
    child.once("error", () => {
      terminated = true;
      resolve();
    });
  });
  let disposal: Promise<void> | undefined;
  const close = () =>
    (disposal ??= (async () => {
      if (child.connected) child.send({ type: "stop" }, () => {});
      const timer = new AbortController();
      try {
        const stopped = await Promise.race([
          exited.then(() => true),
          delay(4000, false, { signal: timer.signal }),
        ]);
        if (!stopped) {
          if (pid) {
            try {
              process.kill(-pid, "SIGKILL");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          }
          child.kill("SIGKILL");
        }
        await exited;
      } finally {
        timer.abort();
        await rm(directory, { recursive: true, force: true });
      }
    })());
  try {
    const deadline = AbortSignal.timeout(options.startupTimeoutMs ?? 15000);
    while (!endpoint) {
      deadline.throwIfAborted();
      if (terminated) throw new Error("Test stage exited before readiness");
      await delay(20, undefined, { signal: deadline });
    }
    const client = new HttpStageClient({ endpoint, conductorToken });
    await client.health(deadline);
    let id = 0;
    async function rpc(
      method: string,
      params: JsonObject = {},
      actor: keyof typeof actorTokens = "alice"
    ) {
      const response = await fetch(`${endpoint}/mcp`, {
        method: "POST",
        signal: AbortSignal.timeout(15000),
        headers: {
          authorization: `Bearer ${actorTokens[actor]}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      if (!response.ok) throw new Error(`Test MCP request failed: ${response.status}`);
      return replySchema.parse(await response.json()).result;
    }
    return {
      directory,
      pid: pid!,
      endpoint,
      conductorToken,
      actorTokens,
      client,
      close,
      rpc,
      async call(name: string, args: JsonObject = {}, actor: keyof typeof actorTokens = "alice") {
        const reply = await rpc("tools/call", { name, arguments: args }, actor);
        const text = reply.content?.find((item) => item.type === "text");
        if (!text || text.type !== "text") throw new Error("Missing tool result");
        return { result: toolResultSchema.parse(JSON.parse(text.text)), content: reply.content! };
      },
      async events() {
        return (await readFile(join(directory, "events.ndjson"), "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => runEventSchema.parse(JSON.parse(line)));
      },
    };
  } catch (error) {
    await close();
    throw new Error(`Test stage startup failed: ${String(error)}\n${redactedDiagnostics()}`, {
      cause: error,
    });
  }
}
