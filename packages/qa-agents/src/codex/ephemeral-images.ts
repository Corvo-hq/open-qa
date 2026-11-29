import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ThreadEvent, Usage } from "@openai/codex-sdk";
import type { CodexEnvironment } from "./environment";

// exec rollouts persist input pixels. Independent image turns instead use the
// pinned app-server's ephemeral thread and audit every raw response item in memory.
// The ordinary SDK stream omits rejected custom calls and cannot replace this audit.
export async function* ephemeralImages(
  environment: CodexEnvironment,
  instruction: string,
  paths: readonly string[],
  signal: AbortSignal
): AsyncGenerator<ThreadEvent> {
  const child = spawn(environment.wrapper, ["app-server"], {
    cwd: environment.cwd,
    env: environment.env,
    stdio: "pipe",
    signal,
  });
  // Never forward raw diagnostics or serialize input/notification bodies into logs.
  child.stderr.resume();
  child.stdin.on("error", () => {});
  let processError = false;
  child.on("error", () => {
    processError = true;
    lines.close();
    child.stdout.destroy();
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const onAbort = () => {
    lines.close();
    child.stdout.destroy();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const send = (method: string, params: object, id?: number) => {
    child.stdin.write(`${JSON.stringify({ method, params, ...(id !== undefined && { id }) })}\n`);
  };
  let rawItems = 0;
  let rawCompletions = 0;
  let usage: Usage = {
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    reasoning_output_tokens: 0,
  };
  send(
    "initialize",
    {
      clientInfo: { name: "open-qa", version: "0.0.0" },
      capabilities: { experimentalApi: true },
    },
    1
  );
  try {
    for await (const line of lines) {
      signal.throwIfAborted();
      const row = JSON.parse(line);
      if (row.error || (row.id !== undefined && row.method))
        throw new Error("Codex ephemeral protocol failed or requested a tool");
      if (row.id === 1) {
        send("initialized", {});
        send(
          "thread/start",
          {
            model: environment.model,
            cwd: environment.cwd,
            approvalPolicy: "never",
            sandbox: "read-only",
            ephemeral: true,
            experimentalRawEvents: true,
            config: {
              model_reasoning_effort: "low",
              web_search: "disabled",
              "sandbox_workspace_write.network_access": false,
            },
          },
          2
        );
      } else if (row.id === 2) {
        if (typeof row.result?.thread?.id !== "string") throw new Error("Missing ephemeral thread");
        send(
          "turn/start",
          {
            threadId: row.result.thread.id,
            input: [
              { type: "text", text: instruction, text_elements: [] },
              ...paths.map((path) => ({ type: "localImage", path })),
            ],
          },
          3
        );
      } else if (row.method === "rawResponseItem/completed") {
        const item = row.params?.item;
        if (!item || typeof item.type !== "string") throw new Error("Invalid raw response item");
        rawItems++;
        if (item.type.endsWith("_call"))
          throw new Error("Codex attempted a tool outside the qa MCP server");
        if (item.type === "message" && item.role === "assistant") {
          const content = item.content;
          if (!Array.isArray(content)) throw new Error("Invalid raw message");
          for (const part of content)
            if (part.type === "output_text" && typeof part.text === "string")
              yield {
                type: "item.completed",
                item: { id: item.id ?? "message", type: "agent_message", text: part.text },
              };
        }
      } else if (row.method === "rawResponse/completed") {
        rawCompletions++;
      } else if (row.method === "thread/tokenUsage/updated") {
        const total = row.params?.tokenUsage?.total;
        if (total)
          usage = {
            input_tokens: total.inputTokens ?? 0,
            output_tokens: total.outputTokens ?? 0,
            cached_input_tokens: total.cachedInputTokens ?? 0,
            cache_write_input_tokens: total.cacheWriteInputTokens ?? 0,
            reasoning_output_tokens: total.reasoningOutputTokens ?? 0,
          };
      } else if (row.method === "turn/completed") {
        if (row.params?.turn?.status !== "completed")
          throw new Error(
            typeof row.params?.turn?.error?.message === "string"
              ? row.params.turn.error.message
              : "Codex image turn failed"
          );
        if (!rawItems || !rawCompletions)
          throw new Error("Codex did not produce an auditable response");
        yield { type: "turn.completed", usage };
        return;
      }
    }
    throw new Error(processError ? "Codex image process failed" : "Codex image stream ended early");
  } finally {
    signal.removeEventListener("abort", onAbort);
    lines.close();
    child.stdin.destroy();
    child.kill("SIGTERM");
  }
}
