import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, resolve } from "node:path";
import type { IsolatedEnvironment } from "./environment";

// Completed results only: concurrent cold probes retain independent cancellation/cleanup.
const maxBudgetSupport = new Map<string, boolean>();

export async function resolveExecutableEntry(command: string, environment: IsolatedEnvironment) {
  const candidates = command.includes("/")
    ? [resolve(environment.cwd, command)]
    : (environment.env.PATH ?? "/usr/bin:/bin")
        .split(delimiter)
        .map((directory) => resolve(environment.cwd, directory, command));
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      // Preserve the entry: multicall shims can behave differently for each symlink alias.
      return candidate;
    } catch {
      // Match PATH lookup: try the next executable; unavailable binaries have no cache entry.
    }
  }
  return undefined;
}

// Help must not load the user's login or receive the actor's API/MCP credentials.
const PROBE_ENV = [
  "PATH",
  "LANG",
  "LC_ALL",
  "TZ",
  "HOME",
  "CLAUDE_CONFIG_DIR",
  "DISABLE_AUTOUPDATER",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
];

export async function supportsMaxBudgetUsd(
  executable: string,
  environment: IsolatedEnvironment,
  signal?: AbortSignal
): Promise<boolean> {
  signal?.throwIfAborted();
  const cached = maxBudgetSupport.get(executable);
  if (cached !== undefined) return cached;
  const supported = await new Promise<boolean | undefined>((resolve) => {
    const child = spawn(executable, ["--help"], {
      cwd: environment.cwd,
      env: Object.fromEntries(
        Object.entries(environment.env).filter(([key]) => PROBE_ENV.includes(key))
      ),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let bytes = 0;
    let stopped = false;
    const kill = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    const stop = () => {
      stopped = true;
      kill();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(stop, 2000);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 256 * 1024) stop();
      else output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 256 * 1024) stop();
    });
    child.once("error", () => {
      stopped = true;
    });
    // Kill descendants retaining pipes, but drain the leader's final help output.
    child.once("exit", kill);
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(
        !stopped && code === 0 ? /(?:^|\s)--max-budget-usd(?:\s|=)/m.test(output) : undefined
      );
    });
  });
  signal?.throwIfAborted();
  if (supported !== undefined) maxBudgetSupport.set(executable, supported);
  return supported ?? false;
}
