import { gatewayModelSchema, validateModel } from "@corvo/qa-engine/model-settings";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentStartOptions } from "@corvo/qa-engine";

declare const __QA_BUNDLED_PI_EXTENSION__: string;

export async function preparePiEnvironment(start: AgentStartOptions, host: NodeJS.ProcessEnv) {
  const access = start.access;
  if (
    access?.mode !== "env" ||
    access.env.CLAUDE_CODE_OAUTH_TOKEN ||
    access.env.ANTHROPIC_AUTH_TOKEN
  )
    throw new Error("Pi requires explicit API key access; subscription login is unsupported");
  const key = access.env.OPENAI_API_KEY ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
  if (!access.env[key]) throw new Error("Pi requires OPENAI_API_KEY or ANTHROPIC_API_KEY");
  if (!start.model?.trim()) throw new Error("Pi requires an explicit model (heal.model)");
  if (key === "OPENAI_API_KEY" && access.env.OPENAI_BASE_URL) gatewayModelSchema.parse(start.model);
  else validateModel(key === "OPENAI_API_KEY" ? "openai" : "anthropic", start.model);
  const baseUrl =
    key === "OPENAI_API_KEY" ? access.env.OPENAI_BASE_URL : access.env.QA_BUDGET_PROXY_URL;
  if (baseUrl) {
    const url = new URL(baseUrl);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("Invalid Pi API base URL");
  }
  const root = await mkdtemp(join(tmpdir(), "open-qa-pi-"));
  try {
    const home = join(root, "home");
    const agent = join(home, ".pi", "agent");
    const cwd = join(root, "work");
    await mkdir(agent, { recursive: true, mode: 0o700 });
    await mkdir(cwd, { mode: 0o700 });
    const bundled = typeof __QA_BUNDLED_PI_EXTENSION__ !== "undefined";
    const extensionPath = bundled
      ? join(root, "qa-extension.mjs")
      : fileURLToPath(import.meta.resolve("@corvo/qa-agents/pi-extension"));
    if (bundled) await writeFile(extensionPath, __QA_BUNDLED_PI_EXTENSION__, { mode: 0o600 });
    const configPath = join(root, "qa.json");
    await writeFile(
      configPath,
      JSON.stringify({
        system: start.system,
        toolMode: start.toolMode,
        ...(start.toolMode === "none" ? {} : { mcp: start.mcp }),
      }),
      { mode: 0o600 }
    );
    const provider = key === "OPENAI_API_KEY" || baseUrl ? "qa" : "anthropic";
    if (provider === "qa")
      await writeFile(
        join(agent, "models.json"),
        JSON.stringify({
          providers: {
            qa: {
              baseUrl: baseUrl ?? "https://api.openai.com/v1",
              api: key === "OPENAI_API_KEY" ? "openai-completions" : "anthropic-messages",
              apiKey: "$" + key,
              authHeader: key === "OPENAI_API_KEY",
              compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
              models: [{ id: start.model, input: ["text", "image"] }],
            },
          },
        }),
        { mode: 0o600 }
      );
    await writeFile(
      join(agent, "settings.json"),
      JSON.stringify({
        compaction: { enabled: false },
        retry: { enabled: false },
        cacheWarming: "off",
        packages: [],
        defaultTools: [],
      }),
      { mode: 0o600 }
    );
    const env: Record<string, string> = {
      HOME: home,
      PI_CODING_AGENT_DIR: agent,
      OPEN_QA_PI_CONFIG: configPath,
      [key]: access.env[key]!,
    };
    for (const name of ["PATH", "LANG", "LC_ALL", "TZ"]) if (host[name]) env[name] = host[name];
    // Resolve relative pnpm PATH entries before switching to the private cwd.
    if (env.PATH)
      env.PATH = env.PATH.split(delimiter)
        .map((entry) => resolve(entry))
        .join(delimiter);
    return {
      cwd,
      env,
      provider,
      configPath,
      extensionPath,
      secrets: [
        ...Object.values(access.env),
        ...(start.toolMode === "none" ? [] : [start.mcp.token]),
      ].filter(Boolean),
      dispose: () => rm(root, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
export type PiEnvironment = Awaited<ReturnType<typeof preparePiEnvironment>>;
