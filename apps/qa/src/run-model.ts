import { parseEnv } from "node:util";
import { open, constants } from "node:fs/promises";
import { join } from "node:path";
import {
  modelSettingsSchema,
  validateModel,
  type ModelSettings,
} from "@corvo/qa-engine/model-settings";
import { hasCode } from "./adapters/local-files";
import type { ModelAccess } from "@corvo/qa-engine";

class EnvPermissionError extends Error {}

export async function readModelEnv(root: string) {
  let file;
  try {
    file = await open(
      join(root, ".env"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    const info = await file.stat();
    if (!info.isFile() || info.size > 65536) throw new Error();
    if (process.platform !== "win32" && info.mode & 0o077)
      throw new EnvPermissionError(
        `Model credentials must be private; run chmod 600 ${JSON.stringify(join(root, ".env"))}`
      );
    return parseEnv(await file.readFile("utf8"));
  } catch (error) {
    if (error instanceof EnvPermissionError) throw error;
    if (hasCode(error, "ENOENT")) return {};
    // eslint-disable-next-line preserve-caught-error -- dotenv parser errors can include credential values.
    throw new Error("Cannot read project .env");
  } finally {
    await file?.close();
  }
}

export function resolveRunModel(
  settings: ModelSettings | undefined,
  env: NodeJS.ProcessEnv,
  cli: { runtime?: string; modelAccess?: string; model?: string } = {},
  injected = false,
  envFile = ".env"
) {
  const stored = modelSettingsSchema.safeParse({
    provider: env.QA_MODEL_PROVIDER || undefined,
    model: env.QA_MODEL_ID || undefined,
    auth: env.QA_MODEL_AUTH || undefined,
  });
  if (!stored.success) throw new Error("Invalid model settings in the environment");
  const provider = cli.runtime
    ? cli.runtime === "codex"
      ? "openai"
      : "anthropic"
    : (settings?.provider ?? stored.data.provider ?? "anthropic");
  const auth = cli.modelAccess
    ? cli.modelAccess === "env"
      ? "api-key"
      : "subscription"
    : (settings?.auth ?? stored.data.auth ?? "subscription");
  const model =
    cli.model ??
    settings?.model ??
    (!stored.data.provider || stored.data.provider === provider ? stored.data.model : undefined);
  validateModel(
    provider,
    model,
    cli.model ? "--model" : settings?.model ? "modelSettings.model" : "QA_MODEL_ID"
  );
  const runtimeId = provider === "openai" ? ("codex" as const) : ("claude-code" as const);
  const modelAccess = auth === "subscription" ? ("login" as const) : ("env" as const);
  let modelCredentials: Extract<ModelAccess, { mode: "env" }> | undefined;
  if (auth === "api-key") {
    const canonical = provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
    const name = settings?.keyEnv ?? canonical;
    const key = Object.hasOwn(env, name) ? env[name] : undefined;
    // Preserve the existing explicit Anthropic gateway invocation.
    const gateway = cli.modelAccess === "env" && !settings?.keyEnv && provider === "anthropic";
    const token = gateway && env.ANTHROPIC_AUTH_TOKEN;
    if (!key?.trim() && !token && !injected)
      throw new Error(
        `Missing ${provider} API key. Set ${name} in ${envFile} or the process environment`
      );
    if (
      settings?.keyEnv &&
      key &&
      !(provider === "anthropic" ? /^sk-ant-api[\w-]+$/ : /^sk-(?!ant-)[\w-]+$/).test(key)
    )
      throw new Error(`${name} (modelSettings.keyEnv) must contain a ${provider} API key`);
    if (key?.startsWith("sk-") && key.startsWith("sk-ant-") !== (provider === "anthropic"))
      throw new Error(`API key in ${name} does not match the ${provider} provider`);
    modelCredentials = {
      mode: "env",
      env: {
        ...(key ? { [canonical]: key } : token ? { ANTHROPIC_AUTH_TOKEN: token } : {}),
        ...(gateway && env.ANTHROPIC_BASE_URL && { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL }),
      },
    };
  }
  return { provider, auth, model, runtimeId, modelAccess, modelCredentials };
}
