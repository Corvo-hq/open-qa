import type { AgentStartOptions } from "@corvo/qa-engine";
import type { AgentProcess } from "@corvo/qa-agents";
import { launchE2bAgent } from "./e2b-agent";
import { AuthenticationError, RateLimitError, Sandbox, ServiceBusyError, TimeoutError } from "e2b";
import { z } from "zod";

export const stageDirectory = "/home/user/open-qa-stage";
export const exportDirectory = "/home/user/open-qa-export";
export interface QaSandbox {
  id: string;
  endpoint: string;
  start(config: Record<string, unknown>, desktop: boolean, signal: AbortSignal): Promise<void>;
  startAgent?(
    start: AgentStartOptions & { runtime?: "pi" },
    signal?: AbortSignal
  ): Promise<AgentProcess>;
  read(path: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  setTimeout(timeoutMs: number): Promise<void>;
  kill(): Promise<void>;
}
export interface QaSandboxInfo {
  id: string;
  metadata: Record<string, string>;
}
export interface QaE2bClient {
  create(
    template: string,
    options: { timeoutMs: number; metadata: Record<string, string> }
  ): Promise<QaSandbox>;
  list(projectId: string): AsyncIterable<QaSandboxInfo>;
  kill(id: string): Promise<void>;
}
export function e2bConfig(env: NodeJS.ProcessEnv) {
  const result = z
    .object({
      QA_E2B_API_KEY: z.string().trim().min(1),
      QA_STAGE_IMAGE_TAG: z.string().regex(/^[a-f0-9]{20}$/),
    })
    .safeParse(env);
  if (!result.success)
    throw new Error("QA_E2B_CONFIG: set QA_E2B_API_KEY and a 20-character QA_STAGE_IMAGE_TAG");
  return { apiKey: result.data.QA_E2B_API_KEY, imageTag: result.data.QA_STAGE_IMAGE_TAG };
}
class QaE2bError extends Error {}
export async function e2bOperation<T>(code: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof QaE2bError) throw error;
    const status =
      error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined;
    if (error instanceof AuthenticationError || status === 401 || status === 403)
      throw new QaE2bError("QA_E2B_AUTH_FAILED: QA credentials were rejected");
    if (error instanceof RateLimitError || status === 429)
      throw new QaE2bError("QA_E2B_RATE_LIMITED: provider rate limit reached; wait and retry");
    if (error instanceof ServiceBusyError || status === 503)
      throw new QaE2bError("QA_E2B_UNAVAILABLE: provider temporarily unavailable; wait and retry");
    if (error instanceof TimeoutError)
      throw new QaE2bError("QA_E2B_TIMEOUT: E2B request timed out");
    throw new QaE2bError(`${code}: QA sandbox operation failed`);
  }
}
export function createQaE2bClient(apiKey: string): QaE2bClient {
  if (!apiKey.trim()) throw new Error("QA_E2B_CONFIG: QA_E2B_API_KEY is required");
  const connection = {
    apiKey,
    domain: "e2b.app",
    apiUrl: "https://api.e2b.app",
    sandboxUrl: "https://sandbox.e2b.app",
    debug: false,
    requestTimeoutMs: 30_000,
    retries: 0,
  };
  return {
    create: (template, options) =>
      e2bOperation("QA_E2B_CREATE_FAILED", async () => {
        const sandbox = await Sandbox.create(template, {
          ...connection,
          ...options,
          lifecycle: { onTimeout: "kill" },
        });
        return {
          id: sandbox.sandboxId,
          endpoint: `https://${sandbox.getHost(4101)}`,
          async start(config, desktop, signal) {
            if (desktop) {
              await sandbox.commands.run("Xvfb :99 -screen 0 1280x720x24 -nolisten tcp", {
                background: true,
                timeoutMs: 0,
                signal,
              });
              await sandbox.commands.run(
                "for i in $(seq 1 50); do xdpyinfo -display :99 >/dev/null 2>&1 && exit 0; sleep 0.1; done; exit 1",
                { timeoutMs: 10_000, signal }
              );
              await sandbox.commands.run("dbus-run-session -- startxfce4", {
                background: true,
                timeoutMs: 0,
                envs: { DISPLAY: ":99" },
                signal,
              });
            }
            await sandbox.commands.run("node /opt/open-qa-stage/stage.mjs", {
              background: true,
              timeoutMs: 0,
              signal,
              envs: {
                QA_STAGE_CONFIG: JSON.stringify(config),
                ...(desktop ? { DISPLAY: ":99" } : {}),
              },
            });
          },
          startAgent: (start, signal) => launchE2bAgent(sandbox, start, signal),
          read: (path, signal) =>
            sandbox.files.read(path, { format: "stream", signal, requestTimeoutMs: 30_000 }),
          setTimeout: (timeoutMs) => sandbox.setTimeout(timeoutMs, { requestTimeoutMs: 10_000 }),
          async kill() {
            await sandbox.kill({ requestTimeoutMs: 10_000 });
          },
        };
      }),
    async *list(projectId) {
      for (const owner of ["open-qa"]) {
        const pages = Sandbox.list({
          ...connection,
          query: { metadata: { owner, projectId }, state: ["running", "paused"] },
        });
        while (pages.hasNext) {
          const entries = await e2bOperation("QA_E2B_LIST_FAILED", () => pages.nextItems());
          for (const entry of entries) yield { id: entry.sandboxId, metadata: entry.metadata };
        }
      }
    },
    kill: (id) =>
      e2bOperation("QA_E2B_KILL_FAILED", async () => {
        await Sandbox.kill(id, { ...connection, requestTimeoutMs: 10_000 });
      }),
  };
}
