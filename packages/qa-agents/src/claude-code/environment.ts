import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelAccess } from "@corvo/qa-engine";
import { QA_SERVER } from "./stream";

const PASSTHROUGH = ["PATH", "LANG", "LC_ALL", "TZ"];
const OWNED = ["HOME", "CLAUDE_CONFIG_DIR"];
const SECRET_NAME = /TOKEN|KEY|SECRET|PASSWORD/i;

export interface IsolatedEnvironment {
  toolMode?: "none";
  // Empty working directory: the actor never starts inside a repository.
  cwd: string;
  env: Record<string, string>;
  mcpConfigPath: string;
  // Values to blank out of anything the adapter reports.
  secrets: string[];
  dispose(): Promise<void>;
}

export interface EnvironmentOptions {
  toolMode?: "none";
  access: ModelAccess;
  mcp: { url: string; token: string };
  hostEnv: NodeJS.ProcessEnv;
  // Resolves inherit-login; only called for that mode.
  inheritedToken: () => Promise<string>;
}

// A throwaway HOME and CLAUDE_CONFIG_DIR plus whitelisted variables, so nothing of the
// developer's own Claude Code setup (CLAUDE.md, plugins, skills, MCP servers, hooks) loads
// and no CLAUDECODE-style variable of a parent session leaks into the actor.
export async function prepareEnvironment(
  options: EnvironmentOptions
): Promise<IsolatedEnvironment> {
  const env: Record<string, string> = {};
  for (const name of PASSTHROUGH) {
    const value = options.hostEnv[name];
    if (value) env[name] = value;
  }
  if (options.access.mode === "env") {
    const owned = Object.keys(options.access.env).filter((name) => OWNED.includes(name));
    if (owned.length > 0)
      throw new Error(`env model access may not set ${owned.join(", ")}; the adapter owns them`);
  }

  const root = await mkdtemp(path.join(tmpdir(), "open-qa-claude-"));
  try {
    const home = path.join(root, "home");
    const configDir = path.join(home, ".claude");
    const cwd = path.join(root, "work");
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await mkdir(cwd);
    // Skips the first-run onboarding the CLI would otherwise go through.
    await writeFile(
      path.join(home, ".claude.json"),
      JSON.stringify({ hasCompletedOnboarding: true })
    );
    Object.assign(env, {
      HOME: home,
      CLAUDE_CONFIG_DIR: configDir,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    if (options.access.mode === "inherit-login")
      env.CLAUDE_CODE_OAUTH_TOKEN = await options.inheritedToken();
    else {
      const source = options.access.env;
      const credential = [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
      ].find((name) => source[name]);
      if (!credential) throw new Error("Claude Code requires an Anthropic credential");
      env[credential] = source[credential]!;
      if (source.ANTHROPIC_BASE_URL) env.ANTHROPIC_BASE_URL = source.ANTHROPIC_BASE_URL;
    }

    // A file rather than an argument keeps the stage token out of the process list.
    const mcpConfigPath = path.join(root, "mcp.json");
    const server = {
      type: "http",
      url: options.mcp.url,
      ...(options.mcp.token && { headers: { Authorization: `Bearer ${options.mcp.token}` } }),
    };
    await writeFile(
      mcpConfigPath,
      JSON.stringify({ mcpServers: options.toolMode === "none" ? {} : { [QA_SERVER]: server } }),
      {
        mode: 0o600,
      }
    );

    const secrets = [
      options.mcp.token,
      ...Object.entries(env)
        .filter(([name]) => SECRET_NAME.test(name))
        .map(([, value]) => value),
    ].filter((value) => value.length >= 8);
    return {
      toolMode: options.toolMode,
      cwd,
      env,
      mcpConfigPath,
      secrets,
      dispose: () => rm(root, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
