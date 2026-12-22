import { ModelConfigError, openaiApiKeyPresets } from "@corvo/qa-engine/model-settings";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentStartOptions } from "@corvo/qa-engine";
import { codexCommand } from "./command";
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

async function bundledModels(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
) {
  const { stdout } = await promisify(execFile)(command, ["debug", "models", "--bundled"], {
    cwd,
    env,
    signal,
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return (JSON.parse(stdout) as { models: Record<string, unknown>[] }).models;
}

// Discover the pinned binary's local catalog once for the selected suite, without reading a login.
export async function validateCodexSubscriptionModels(
  requested: ReadonlySet<string> | ReadonlyMap<string, string>
) {
  if (!requested.size) return;
  const home = await mkdtemp(join(tmpdir(), "open-qa-codex-catalog-"));
  try {
    const entries = await bundledModels(codexCommand(), home, { HOME: home, CODEX_HOME: home });
    for (const model of requested.keys()) {
      if (!entries.some((entry) => entry.slug === model))
        throw new ModelConfigError(
          `Model ${model} is not in the pinned Codex subscription catalog${"get" in requested ? ` (${requested.get(model)})` : ""}. Choose a bundled model or use API key authentication.`
        );
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export async function prepareEnvironment(
  start: AgentStartOptions,
  options: EnvironmentOptions,
  signal?: AbortSignal
) {
  const apiKey = start.access?.mode === "env" ? start.access.env.OPENAI_API_KEY : undefined;
  if (start.access?.mode === "env" && !apiKey)
    throw new Error("Codex requires OPENAI_API_KEY or subscription login");
  const login = apiKey
    ? undefined
    : await readInheritedLogin(options.loginConfigDir, options.minLoginValidityMs);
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
    const models = await bundledModels(options.command, cwd, env, signal);
    const model = start.model ?? (apiKey ? openaiApiKeyPresets[0] : DEFAULT_CODEX_MODEL);
    const entry =
      models?.find((candidate) => candidate.slug === model) ??
      (apiKey && models?.find((candidate) => candidate.slug === DEFAULT_CODEX_MODEL));
    if (!entry) throw new Error("Model is not in the pinned Codex catalog");
    const catalog = join(home, "qa-model-catalog.json");
    await writeFile(
      catalog,
      JSON.stringify({
        models: [
          {
            ...entry,
            slug: model,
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
    if (login) await writeFile(join(home, "auth.json"), login.authJson, { mode: 0o600 });
    if (apiKey) env.OPENAI_API_KEY = apiKey;
    const baseUrl = start.access?.mode === "env" && start.access.env.QA_BUDGET_PROXY_URL;
    const config = [
      `model = ${tomlString(model)}`,
      `web_search = "disabled"`,
      `model_catalog_json = ${tomlString(catalog)}`,
      `developer_instructions = ${tomlString(start.system)}`,
      ...(apiKey
        ? [
            'model_provider = "qa_openai"',
            "[model_providers.qa_openai]",
            'name = "OpenAI"',
            `base_url = ${tomlString(baseUrl || "https://api.openai.com/v1")}`,
            'wire_api = "responses"',
            'env_key = "OPENAI_API_KEY"',
          ]
        : []),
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
      secrets: [...(login?.secrets ?? [apiKey!]), start.mcp.token],
      dispose,
    };
  } catch (error) {
    await dispose();
    // execFile errors can include diagnostic data; credential files are not installed during wrapper validation or discovery.
    throw error;
  }
}
export type CodexEnvironment = Awaited<ReturnType<typeof prepareEnvironment>>;
