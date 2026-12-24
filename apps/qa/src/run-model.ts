import { parseEnv } from "node:util";
import { open, constants } from "node:fs/promises";
import { join } from "node:path";
import {
  ModelConfigError,
  modelMatchesProvider,
  modelSettingsSchema,
  validateModel,
  type ModelSettings,
} from "@corvo/qa-engine/model-settings";
import { hasCode } from "./adapters/local-files";
import type { ModelAccess, QaConfig } from "@corvo/qa-engine";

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
      throw new ModelConfigError(
        `Model credentials must be private; run chmod 600 ${JSON.stringify(join(root, ".env"))}`
      );
    return parseEnv(await file.readFile("utf8"));
  } catch (error) {
    if (error instanceof ModelConfigError) throw error;
    if (hasCode(error, "ENOENT")) return {};
    // Parser errors may include credential values.
    throw new ModelConfigError("Cannot read project .env. Use a regular file of at most 64 KiB.");
  } finally {
    await file?.close();
  }
}

export function resolveRunModel(
  settings: ModelSettings | undefined,
  env: NodeJS.ProcessEnv,
  cli: { runtime?: string; modelAccess?: string; model?: string } = {},
  injected = false,
  envFile = ".env",
  hardBudget = false
) {
  const stored = modelSettingsSchema.safeParse({
    provider: env.QA_MODEL_PROVIDER || undefined,
    model: env.QA_MODEL_ID || undefined,
    auth: env.QA_MODEL_AUTH || undefined,
  });
  if (!stored.success)
    throw new ModelConfigError(
      "Invalid model settings in the environment. Check QA_MODEL_PROVIDER, QA_MODEL_ID and QA_MODEL_AUTH."
    );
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
      throw new ModelConfigError(
        `Missing ${provider} API key. Set ${name} in ${envFile} or the process environment`,
        settings?.keyEnv ? "modelSettings.keyEnv" : undefined
      );
    if (
      settings?.keyEnv &&
      key &&
      !(provider === "anthropic" ? /^sk-ant-api[\w-]+$/ : /^sk-(?!ant-)[\w-]+$/).test(key)
    )
      throw new ModelConfigError(
        `${name} (modelSettings.keyEnv) must contain a ${provider} API key`,
        "modelSettings.keyEnv"
      );
    if (key?.startsWith("sk-") && key.startsWith("sk-ant-") !== (provider === "anthropic"))
      throw new ModelConfigError(
        `API key in ${name} does not match the ${provider} provider`,
        settings?.keyEnv ? "modelSettings.keyEnv" : undefined
      );
    modelCredentials = {
      mode: "env",
      env: {
        ...(key ? { [canonical]: key } : token ? { ANTHROPIC_AUTH_TOKEN: token } : {}),
        ...((gateway || hardBudget) &&
          provider === "anthropic" &&
          env.ANTHROPIC_BASE_URL && { ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL }),
        ...(hardBudget &&
          provider === "openai" &&
          env.OPENAI_BASE_URL && { OPENAI_BASE_URL: env.OPENAI_BASE_URL }),
      },
    };
  }
  return { hardBudget, provider, auth, model, runtimeId, modelAccess, modelCredentials };
}

export function resolveRoleModels(
  config: QaConfig,
  selection: ReturnType<typeof resolveRunModel>,
  modelEnv: NodeJS.ProcessEnv,
  flow: string,
  catalog: Map<string, string>,
  injected: { runtime?: unknown; healRuntime?: unknown; credentials?: unknown } = {}
) {
  for (const role of ["judge", "reviewer", "classifier"] as const)
    validateModel(
      selection.provider,
      config[role]?.localModel?.[selection.provider],
      `config.yaml ${role}.localModel.${selection.provider}`
    );
  const healRuntime = config.heal?.runtime ?? selection.runtimeId;
  if (selection.modelCredentials && healRuntime !== selection.runtimeId && healRuntime !== "pi")
    throw new ModelConfigError("Heal runtime must match the API key provider");
  let healCredentials;
  let healModel = config.heal?.model;
  if (healRuntime === "pi") {
    const provider = modelEnv.OPENAI_API_KEY ? "openai" : "anthropic";
    const name = provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
    const key = modelEnv[name];
    if (!key && !injected.credentials && !injected.healRuntime)
      throw new ModelConfigError(`Pi healing requires ${name} in .env or the process environment`);
    if (!(provider === "openai" && modelEnv.OPENAI_BASE_URL))
      validateModel(
        provider,
        config.heal?.model,
        provider === "openai"
          ? "config.yaml heal.model (Pi selected OpenAI because OPENAI_API_KEY is set)"
          : "config.yaml heal.model"
      );
    healCredentials = {
      mode: "env" as const,
      env: {
        ...(key && { [name]: key }),
        ...(selection.hardBudget &&
          provider === "anthropic" &&
          modelEnv.ANTHROPIC_BASE_URL && { ANTHROPIC_BASE_URL: modelEnv.ANTHROPIC_BASE_URL }),
        ...(provider === "openai" &&
          modelEnv.OPENAI_BASE_URL && { OPENAI_BASE_URL: modelEnv.OPENAI_BASE_URL }),
      },
    };
  } else {
    if (
      healRuntime === selection.runtimeId &&
      (!healModel || !modelMatchesProvider(selection.provider, healModel))
    )
      healModel = selection.model;
    validateModel(
      healRuntime === "codex" ? "openai" : "anthropic",
      healModel,
      "config.yaml heal.model"
    );
  }

  if (selection.auth === "subscription") {
    if (selection.runtimeId === "codex" && !injected.runtime) {
      if (selection.model) catalog.set(selection.model, `Flow ${flow} actor`);
      for (const role of ["judge", "reviewer", "classifier"] as const) {
        const model = config[role]?.localModel?.openai;
        if (model) catalog.set(model, `Flow ${flow}, config.yaml ${role}.localModel.openai`);
      }
    }
    if (
      healRuntime === "codex" &&
      healModel &&
      config.heal?.model === healModel &&
      !injected.healRuntime
    )
      catalog.set(healModel, `Flow ${flow}, config.yaml heal.model`);
  }
  return { healModel, healCredentials };
}
