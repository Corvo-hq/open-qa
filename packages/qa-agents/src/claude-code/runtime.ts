import { validateModel } from "@corvo/qa-engine/model-settings";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import {
  DEFAULT_MODEL_ACCESS,
  type AgentRuntime,
  type AgentSession,
  type AgentStartOptions,
} from "@corvo/qa-engine";
import { resolveExecutableEntry, supportsMaxBudgetUsd } from "./capabilities";
import { claudeArgs } from "./args";
import { readInheritedLogin } from "./credentials";
import { prepareEnvironment } from "./environment";
import { ClaudeCodeSession, type SessionTimings } from "./session";

export interface ClaudeCodeRuntimeOptions extends Partial<SessionTimings> {
  command?: string;
  // Where inherit-login reads the developer's login; defaults to their CLAUDE_CONFIG_DIR or ~/.claude.
  loginConfigDir?: string;
  // inherit-login refuses a token that expires sooner than this.
  minLoginValidityMs?: number;
  hostEnv?: NodeJS.ProcessEnv;
}

export class ClaudeCodeRuntime implements AgentRuntime {
  readonly id = "claude-code";
  constructor(private readonly options: ClaudeCodeRuntimeOptions = {}) {}

  async start(options: AgentStartOptions, signal?: AbortSignal): Promise<AgentSession> {
    signal?.throwIfAborted();
    validateModel("anthropic", options.model);
    const hostEnv = this.options.hostEnv ?? process.env;
    const loginConfigDir =
      this.options.loginConfigDir ?? hostEnv.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude");
    const environment = await prepareEnvironment({
      toolMode: options.toolMode,
      access: options.access ?? DEFAULT_MODEL_ACCESS,
      mcp: options.mcp,
      hostEnv,
      inheritedToken: async () =>
        (await readInheritedLogin(loginConfigDir, this.options.minLoginValidityMs ?? 15 * 60_000))
          .accessToken,
    });
    const command = this.options.command ?? "claude";
    try {
      signal?.throwIfAborted();
      const executable = await resolveExecutableEntry(command, environment);
      signal?.throwIfAborted();
      if (!executable) {
        throw new Error(
          `Could not start Claude Code (${command}): executable not found or not executable`
        );
      }
      const metered = Boolean(
        environment.env.ANTHROPIC_API_KEY || environment.env.ANTHROPIC_AUTH_TOKEN
      );
      const maxBudgetUsd =
        metered &&
        options.maxBudgetUsd !== undefined &&
        (await supportsMaxBudgetUsd(executable, environment, signal))
          ? options.maxBudgetUsd
          : undefined;
      signal?.throwIfAborted();
      if (options.maxBudgetUsd !== undefined && maxBudgetUsd === undefined)
        console.warn(
          "Claude Code could not apply --max-budget-usd. Only reported usage can be checked."
        );
      const child = spawn(
        executable,
        claudeArgs({
          toolMode: options.toolMode,
          mcpConfigPath: environment.mcpConfigPath,
          system: options.system,
          model: options.model,
          maxBudgetUsd,
        }),
        // Its own process group, so close() can end everything Claude Code starts.
        { cwd: environment.cwd, env: environment.env, detached: true, stdio: "pipe" }
      );
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", (error) =>
          reject(new Error(`Could not start Claude Code (${command}): ${error.message}`))
        );
      });
      const session = new ClaudeCodeSession(
        child,
        environment,
        {
          interruptGraceMs: this.options.interruptGraceMs ?? 5000,
          closeGraceMs: this.options.closeGraceMs ?? 5000,
          killGraceMs: this.options.killGraceMs ?? 2000,
        },
        metered
      );
      if (signal?.aborted) {
        await session.close();
        signal.throwIfAborted();
      }
      return session;
    } catch (error) {
      await environment.dispose();
      throw error;
    }
  }
}
