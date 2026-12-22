import { expect, it } from "vitest";
import { mkdtemp, chmod, symlink, writeFile, rm, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretRedactor } from "@corvo/qa-engine";
import { createEngine } from "./engine";
import { readModelEnv, resolveRunModel, resolveRoleModels } from "./run-model";
import { modelSettingsSchema } from "@corvo/qa-engine/model-settings";
import { parseYamlSource } from "./flow-source";
import { qaConfigSchema, suiteSchema, resolveFlowDefaults } from "@corvo/qa-engine";

it("merges project, suite and flow settings before applying local defaults and CLI flags", () => {
  const merged = resolveFlowDefaults(
    { modelSettings: { model: "custom" } },
    qaConfigSchema.parse({
      defaults: { modelSettings: { auth: "api-key", provider: "anthropic" } },
    }),
    suiteSchema.parse({ modelSettings: { provider: "openai" } })
  ) as { modelSettings: Parameters<typeof resolveRunModel>[0] };
  const key = "sk-proj-fake-example";
  const env = {
    QA_MODEL_PROVIDER: "anthropic",
    QA_MODEL_ID: "sonnet",
    OPENAI_API_KEY: key,
    ANTHROPIC_API_KEY: "sk-ant-api03-fake-test",
  };
  expect(resolveRunModel(merged.modelSettings, env)).toMatchObject({
    model: "custom",
    runtimeId: "codex",
    modelCredentials: { mode: "env", env: { OPENAI_API_KEY: key } },
  });
  expect(
    resolveRunModel(merged.modelSettings, env, { runtime: "claude-code", modelAccess: "login" })
  ).toMatchObject({ runtimeId: "claude-code", auth: "subscription", modelCredentials: undefined });
  expect(resolveRunModel(undefined, {})).toMatchObject({
    provider: "anthropic",
    auth: "subscription",
  });
});
it("rejects mismatched models, missing keys and inline credentials without echoing values", () => {
  const secret = "sk-ant-api03-synthetic-fixture";
  for (const bad of [{ keyEnv: secret }, { key: secret }, { model: secret }])
    expect(modelSettingsSchema.safeParse(bad).success).toBe(false);
  expect(() => parseYamlSource("flow.yaml", "modelSettings: {key: " + secret + "}")).toThrow(
    /^Inline provider credentials are forbidden/
  );
  expect(() => resolveRunModel({ provider: "openai", model: "claude-sonnet-4" }, {})).toThrow(
    "does not belong"
  );
  expect(() =>
    resolveRunModel({ provider: "openai", auth: "api-key", keyEnv: "MY_QA_TOKEN" }, {})
  ).toThrow("Set MY_QA_TOKEN");
  expect(
    resolveRunModel(
      { provider: "anthropic", auth: "api-key", keyEnv: "MY_QA_TOKEN" },
      { MY_QA_TOKEN: secret }
    ).modelCredentials?.env
  ).toEqual({ ANTHROPIC_API_KEY: secret });
});

it("rejects credentials for the wrong provider and unrelated env aliases", () => {
  expect(() =>
    resolveRunModel(
      { provider: "openai", auth: "api-key" },
      { OPENAI_API_KEY: "sk-ant-api03-synthetic" }
    )
  ).toThrow("OPENAI_API_KEY does not match");
  expect(() =>
    resolveRunModel(
      { provider: "anthropic", auth: "api-key", keyEnv: "OTHER_TOKEN" },
      { OTHER_TOKEN: "synthetic-unrelated-token" }
    )
  ).toThrow("OTHER_TOKEN (modelSettings.keyEnv)");
});
it("requires a private regular .env and rejects symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-env-read-"));
  try {
    const file = join(root, ".env");
    await writeFile(file, "QA_MODEL_ID=example", { mode: 0o644 });
    await chmod(file, 0o644);
    await expect(readModelEnv(root)).rejects.toThrow("chmod 600");
    await chmod(file, 0o600);
    await rename(file, join(root, "target"));
    await symlink("target", file);
    await expect(readModelEnv(root)).rejects.toThrow("Cannot read");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("registers an opaque gateway credential before any session starts but keeps its URL public", () => {
  const redactor = new SecretRedactor();
  const url = "https://fixture.invalid";
  const token = "synthetic-gateway-credential";
  const healToken = "synthetic-heal-credential";
  createEngine({
    root: "/unused",
    allowConsumerHooks: false,
    brief: { qaMd: "", personas: {} },
    target: { url },
    redactor,
    healCredentials: { mode: "env", env: { OPENAI_API_KEY: healToken } },
    modelCredentials: {
      mode: "env",
      env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: token },
    },
  });
  expect(redactor.text([url, token, healToken].join(" "))).toBe(url + " [redacted] [redacted]");
});
it("allows ordinary sk labels in QA source and reads historical team deployment names", () => {
  expect(
    parseYamlSource("flow.yaml", "selector: .sk-fading-circle\nlabel: sk-xxxxxxxxxxxxxxxx").value
  ).toMatchObject({ selector: ".sk-fading-circle" });
  expect(
    qaConfigSchema.parse({
      judge: { model: "claude-sonnet-4@20250514" },
      heal: { runtime: "pi", model: "team model @east" },
    }).heal?.model
  ).toBe("team model @east");
});

it("uses each flow's compatible heal override or actor model for a mixed suite", () => {
  const config = qaConfigSchema.parse({ heal: { model: "opus" } });
  const catalog = new Map<string, string>();
  for (const [provider, model, heal] of [
    ["anthropic", "sonnet", "opus"],
    ["openai", "gpt-5.6-sol", "gpt-5.6-sol"],
  ] as const) {
    const selected = resolveRunModel({ provider, model }, {});
    expect(resolveRoleModels(config, selected, {}, provider, catalog).healModel).toBe(heal);
  }
  expect([...catalog.keys()]).toEqual(["gpt-5.6-sol"]);
});

it.each(["openai", "anthropic"] as const)(
  "keeps an aliased %s key on its direct provider in ordinary runs",
  (provider) => {
    const key = provider === "openai" ? "sk-proj-test-alias" : "sk-ant-api-test-alias";
    const result = resolveRunModel(
      { provider, auth: "api-key", keyEnv: "QA_ALIAS_KEY" },
      {
        QA_ALIAS_KEY: key,
        OPENAI_BASE_URL: "https://heal.invalid/v1",
        ANTHROPIC_BASE_URL: "https://heal.invalid",
      }
    );
    expect(result.modelCredentials?.env).toEqual({
      [provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"]: key,
    });
  }
);
