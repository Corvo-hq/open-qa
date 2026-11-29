import { spawn } from "node:child_process";
import type { AgentRuntime, AgentSession, AgentStartOptions } from "@corvo/qa-engine";
import { defaultPiCommand } from "./command";
import { loadPiPrices } from "./pricing";
import { preparePiEnvironment } from "./environment";
import { PiSession, type PiTimings } from "./session";

export interface PiRuntimeOptions extends Partial<PiTimings> {
  command?: string;
  hostEnv?: NodeJS.ProcessEnv;
}
export class PiRuntime implements AgentRuntime {
  readonly id = "pi";
  constructor(private options: PiRuntimeOptions = {}) {}
  async start(start: AgentStartOptions, signal?: AbortSignal): Promise<AgentSession> {
    signal?.throwIfAborted();
    const environment = await preparePiEnvironment(start, this.options.hostEnv ?? process.env);
    let session: PiSession | undefined;
    try {
      const prices = await loadPiPrices(start, signal);
      signal?.throwIfAborted();
      const args = [
        "--mode",
        "rpc",
        "--no-session",
        "--no-builtin-tools",
        "--tools",
        start.toolMode === "none" ? "" : "mcp__qa__*",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "--thinking",
        "off",
        "--provider",
        environment.provider,
        "--model",
        start.model!,
        "-e",
        environment.extensionPath,
      ];
      const command = this.options.command ?? (await defaultPiCommand());
      signal?.throwIfAborted();
      const child = spawn(command, args, {
        cwd: environment.cwd,
        env: environment.env,
        detached: true,
        stdio: "pipe",
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", () => reject(new Error("Could not start Pi CLI")));
      });
      session = new PiSession(
        child,
        environment,
        {
          startupTimeoutMs: this.options.startupTimeoutMs ?? 15_000,
          interruptGraceMs: this.options.interruptGraceMs ?? 3000,
          closeGraceMs: this.options.closeGraceMs ?? 3000,
          killGraceMs: this.options.killGraceMs ?? 1000,
        },
        start.toolMode === "none",
        prices
      );
      await session.initialize(signal);
      return session;
    } catch (error) {
      if (session) await session.close();
      else await environment.dispose();
      throw error;
    }
  }
}
