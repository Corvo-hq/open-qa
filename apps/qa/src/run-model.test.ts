import { expect, it } from "vitest";
import { resolveRunModel } from "./run-model";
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
