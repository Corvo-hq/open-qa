import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

export type LocalCommand = (command: string, args: string[], timeoutMs?: number) => Promise<void>;
export const localCommand: LocalCommand = async (command, args, timeoutMs = 30_000) => {
  try {
    await promisify(execFile)(command, args, {
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
    });
  } catch {
    // Subprocess output may contain credentials. Callers supply actionable context.
    throw new Error("Local command failed or timed out");
  }
};
export function playwrightCli(): string {
  // Locate the stage's browser dependency without importing stage code in the host.
  return join(
    dirname(
      createRequire(import.meta.resolve("@corvo/qa-stage/cli")).resolve("playwright/package.json")
    ),
    "cli.js"
  );
}
