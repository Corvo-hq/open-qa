import { validateModel } from "@corvo/qa-engine/model-settings";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime, AgentSession, AgentStartOptions } from "@corvo/qa-engine";
import { Codex } from "@openai/codex-sdk";
import { codexCommand } from "./command";
import { prepareEnvironment } from "./environment";
import { CodexSession } from "./session";

export interface CodexRuntimeOptions {
  command?: string;
  loginConfigDir?: string;
  minLoginValidityMs?: number;
  hostEnv?: NodeJS.ProcessEnv;
  killGraceMs?: number;
}
export class CodexRuntime implements AgentRuntime {
  readonly id = "codex";
  constructor(private readonly options: CodexRuntimeOptions = {}) {}
  async start(options: AgentStartOptions, signal?: AbortSignal): Promise<AgentSession> {
    signal?.throwIfAborted();
    validateModel("openai", options.model);
    const hostEnv = this.options.hostEnv ?? process.env;
    const killGraceMs = this.options.killGraceMs ?? 1000;
    const environment = await prepareEnvironment(
      options,
      {
        command: this.options.command ?? codexCommand(),
        hostEnv,
        loginConfigDir:
          this.options.loginConfigDir ?? hostEnv.CODEX_HOME ?? join(homedir(), ".codex"),
        minLoginValidityMs: this.options.minLoginValidityMs ?? 30 * 60_000,
        killGraceMs,
      },
      signal
    );
    try {
      signal?.throwIfAborted();
      const codex = new Codex({ codexPathOverride: environment.wrapper, env: environment.env });
      const thread = codex.startThread({
        model: environment.model,
        modelReasoningEffort: "low",
        workingDirectory: environment.cwd,
        skipGitRepoCheck: true,
        sandboxMode: "read-only",
        approvalPolicy: "never",
        networkAccessEnabled: false,
        webSearchMode: "disabled",
      });
      return new CodexSession(thread, environment, killGraceMs);
    } catch (error) {
      await environment.dispose();
      throw error;
    }
  }
}
