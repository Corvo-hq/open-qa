import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { compile, SecretRedactor } from "@corvo/qa-engine";
import { FakeExecutor, FakeStage, MemoryRunStore, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { FileHookRunner, HookRegistry } from "./api";
import { createEngine } from "../engine";
import { loadFlowDocuments } from "../flow-loader";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "independent-consumer-"));
  roots.push(root);
  await cp(new URL("../../examples/consumer/", import.meta.url), root, { recursive: true });
  await mkdir(join(root, "node_modules/@corvo"), { recursive: true });
  await symlink(
    fileURLToPath(new URL("../../", import.meta.url)),
    join(root, "node_modules/@corvo/qa")
  );
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  return root;
}

it.each([
  { origin: "cli", optIn: undefined, injected: false, enabled: true },
  { origin: "server", optIn: undefined, injected: false, enabled: false },
  { origin: "server", optIn: true, injected: false, enabled: true },
  { origin: "server", optIn: undefined, injected: true, enabled: true },
] as const)(
  "engine honors trusted consumer policy: %j",
  async ({ origin, optIn, injected, enabled }) => {
    const root = await fixture();
    const manifest = JSON.parse(await readFile(join(root, "hooks/registry.json"), "utf8"));
    await writeFile(
      join(root, "hooks/registry.json"),
      JSON.stringify({ ...manifest, publicEnv: ["QA_FIXTURE_USERNAME"] })
    );
    const env: NodeJS.ProcessEnv = {
      QA_FIXTURE_USERNAME: "public-fixture-name",
      QA_PRIVATE_TOKEN: "private-fixture-token",
    };
    await writeFile(
      join(root, "hooks/registry.ts"),
      `
      import { HookRegistry } from "@corvo/qa/hooks";
      export function createRegistry({ env }) {
        env.FACTORY_LOADED = "yes";
        return new HookRegistry().register("fixture.seed", async () => ({ vars: { fixtureId: "loaded" } }));
      }
    `
    );
    const [document] = await loadFlowDocuments(root);
    const runtime = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
    const redactor = new SecretRedactor();
    const engine = createEngine({
      root,
      origin,
      allowConsumerHooks: optIn,
      consumerPublicEnv: injected ? ["QA_FIXTURE_USERNAME"] : undefined,
      env,
      redactor,
      placement: origin === "server" ? "e2b" : "local-host",
      executor: new FakeExecutor(),
      runtime,
      stageRuntime: () => runtime,
      reviewer: {
        evaluate: async () => ({
          status: "completed",
          reason: "Fixture",
          checks: [],
          findings: [],
        }),
      },
      credentials: { resolve: async () => ({ mode: "env", env: {} }) },
      runStore: new MemoryRunStore(),
      connectStage: () => new FakeStage(),
      hooks: injected
        ? new FileHookRunner({
            root,
            registry: new HookRegistry().register("fixture.seed", async () => ({
              vars: { fixtureId: "injected" },
            })),
          })
        : undefined,
      target: { url: "https://example.test" },
      brief: { qaMd: "" },
      retries: 0,
    });
    // Engine assembly reads static metadata only, even for a trusted CLI root.
    expect(env.FACTORY_LOADED).toBeUndefined();
    expect(redactor.contains("public-fixture-name")).toBe(!enabled);
    expect(redactor.contains("private-fixture-token")).toBe(true);
    const result = await engine.run(
      compile({ ...document!.flow, setup: [{ hook: "fixture.seed" }], teardown: [] })
    );

    expect(result.verdict, JSON.stringify(result)).toBe(enabled ? "passed" : "error");
    expect(env.FACTORY_LOADED).toBe(enabled && !injected ? "yes" : undefined);
  }
);
