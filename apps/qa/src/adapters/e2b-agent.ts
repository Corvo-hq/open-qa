import type { AgentProcess } from "@corvo/qa-agents";
import type { AgentStartOptions } from "@corvo/qa-engine";
import type { Sandbox } from "e2b";

/** E2B stdout is push-based; cap pending output even when the conductor stops reading. */
export async function launchE2bAgent(
  sandbox: Sandbox,
  start: AgentStartOptions & { runtime?: "pi" },
  signal?: AbortSignal
): Promise<AgentProcess> {
  signal?.throwIfAborted();
  const chunks: string[] = [];
  let size = 0;
  let ended = false;
  let failed = false;
  let wake: (() => void) | undefined;
  let terminate: (() => Promise<void>) | undefined = undefined;
  const stop = () => {
    ended = true;
    wake?.();
  };
  const handle = await sandbox.commands.run("node /opt/open-qa-stage/stage.mjs --agent", {
    background: true,
    stdin: true,
    timeoutMs: 0,
    signal,
    envs: { QA_AGENT_CONFIG: JSON.stringify(start) },
    onStdout(chunk) {
      if (ended) return;
      size += chunk.length;
      if (size > 4 * 1_048_576) {
        failed = true;
        stop();
        void terminate?.().catch(() => {});
      } else {
        chunks.push(chunk);
        wake?.();
      }
    },
    // Native stderr is deliberately discarded: SDK/CLI errors may contain credentials.
    onStderr() {},
  });
  let closing: Promise<void> | undefined;
  terminate = () =>
    (closing ??= (async () => {
      stop();
      // EOF lets the worker close the native session and its detached process group.
      try {
        await handle.closeStdin({ requestTimeoutMs: 5000 });
      } catch {
        /* kill below */
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          handle.wait(),
          new Promise<never>((_, reject) => {
            // Native defaults can take 5s graceful + 2s TERM + 4s descendant cleanup.
            timer = setTimeout(() => reject(new Error("Agent shutdown timed out")), 15_000);
            timer.unref();
          }),
        ]);
      } catch {
        await handle.kill();
      } finally {
        clearTimeout(timer);
      }
    })());
  void handle.wait().then(stop, () => {
    failed = true;
    stop();
  });
  if (failed || signal?.aborted) await terminate();
  return {
    output: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const chunk = chunks.shift();
          if (chunk !== undefined) {
            size -= chunk.length;
            yield chunk;
            continue;
          }
          if (ended) {
            if (failed) throw new Error("Stage agent process failed");
            return;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
        }
      },
    },
    async send(message) {
      if (ended || message.length > 1_048_576)
        throw new Error("Stage agent input unavailable or too large");
      await handle.sendStdin(message, { requestTimeoutMs: 10000 });
    },
    close: terminate,
  };
}
