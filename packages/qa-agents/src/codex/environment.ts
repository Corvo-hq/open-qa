import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentStartOptions } from "@corvo/qa-engine";
import { readInheritedLogin } from "./credentials";
import { checkWrapper, wrapperScript } from "./wrapper";

function tomlString(value: string) {
  // JSON escapes C0 controls; TOML also forbids an unescaped DEL.
  return JSON.stringify(value).replaceAll("\u007f", "\\u007f");
}

export const DEFAULT_CODEX_MODEL = "gpt-5.6-sol";
export const DISABLED_FEATURES = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "goals",
  "apps",
  "multi_agent",
  "plugins",
  "memories",
  "hooks",
  "tool_suggest",
];
export interface EnvironmentOptions {
  command: string;
  hostEnv: NodeJS.ProcessEnv;
  loginConfigDir: string;
  minLoginValidityMs: number;
  killGraceMs: number;
}

export async function prepareEnvironment(
  start: AgentStartOptions,
  options: EnvironmentOptions,
  signal?: AbortSignal
) {
  if (start.access && start.access.mode !== "inherit-login")
    throw new Error("Codex QA supports only ChatGPT subscription login on local-host");
  const login = await readInheritedLogin(options.loginConfigDir, options.minLoginValidityMs);
  const root = await mkdtemp(join(tmpdir(), "open-qa-codex-"));
  const dispose = () => rm(root, { recursive: true, force: true });
  try {
    await chmod(root, 0o700);
    const home = join(root, "home");
    const cwd = join(root, "work");
    await mkdir(home, { mode: 0o700 });
    await mkdir(cwd, { mode: 0o700 });
    const env: Record<string, string> = { HOME: home, CODEX_HOME: home };
    for (const key of ["PATH", "LANG", "LC_ALL", "TZ"])
      if (options.hostEnv[key]) env[key] = options.hostEnv[key]!;
    const wrapper = join(root, "codex");
    await writeFile(wrapper, wrapperScript(process.execPath), { mode: 0o700 });
    // Fail before installing credentials if the temp filesystem cannot execute the wrapper.
    await checkWrapper(wrapper, env, signal);
    // Catalog discovery runs without credentials or the developer's config.
    const { stdout } = await promisify(execFile)(
      options.command,
      ["debug", "models", "--bundled"],
      {
        cwd,
        env,
        signal,
        timeout: 10_000,
        maxBuffer: 8 * 1024 * 1024,
      }
    );
    const model = start.model ?? DEFAULT_CODEX_MODEL;
    const models = (JSON.parse(stdout) as { models?: Record<string, unknown>[] }).models;
    const entry = models?.find((candidate) => candidate.slug === model);
    if (!entry) throw new Error(`Model ${model} is not in the pinned Codex catalog`);
    const catalog = join(home, "qa-model-catalog.json");
    await writeFile(
      catalog,
      JSON.stringify({
        models: [
          {
            ...entry,
            tool_mode: "direct",
            shell_type: "disabled",
            apply_patch_tool_type: null,
            multi_agent_version: null,
            supports_search_tool: false,
          },
        ],
      }),
      { mode: 0o600 }
    );
    await writeFile(join(home, "auth.json"), login.authJson, { mode: 0o600 });
    const config = [
      `model = ${tomlString(model)}`,
      `web_search = "disabled"`,
      `model_catalog_json = ${tomlString(catalog)}`,
      `developer_instructions = ${tomlString(start.system)}`,
      `[tools.experimental_request_user_input]`,
      `enabled = false`,
      `[skills]`,
      `include_instructions = false`,
      `[skills.bundled]`,
      `enabled = false`,
      `[features]`,
      ...DISABLED_FEATURES.map((feature) => `${feature} = false`),
      `[shell_environment_policy]`,
      `inherit = "none"`,
      ...(start.toolMode === "none"
        ? []
        : [
            `[mcp_servers.qa]`,
            `url = ${tomlString(start.mcp.url)}`,
            `bearer_token_env_var = "QA_STAGE_TOKEN"`,
            `default_tools_approval_mode = "approve"`,
          ]),
      "",
    ].join("\n");
    await writeFile(join(home, "config.toml"), config, { mode: 0o600 });
    if (start.toolMode !== "none") env.QA_STAGE_TOKEN = start.mcp.token;
    await writeFile(
      `${wrapper}.json`,
      JSON.stringify({
        command: options.command,
        cwd,
        parentPid: process.pid,
        root,
        graceMs: options.killGraceMs,
      }),
      { mode: 0o600 }
    );
    return {
      toolMode: start.toolMode,
      root,
      home,
      cwd,
      env,
      wrapper,
      model,
      secrets: [...login.secrets, start.mcp.token],
      dispose,
    };
  } catch (error) {
    await dispose();
    // execFile errors can include diagnostic data; credential files are not installed during wrapper validation or discovery.
    throw error;
  }
}
export type CodexEnvironment = Awaited<ReturnType<typeof prepareEnvironment>>;
