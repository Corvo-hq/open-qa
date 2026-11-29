import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { compile, runFlow } from "@corvo/qa-engine";
import {
  FakeClock,
  FakeExecutor,
  FakeStage,
  MemoryRunStore,
  ScriptedRuntime,
} from "@corvo/qa-engine/testing";
import { FileHookRunner, HookRegistry } from "./api";
import { consumerManifest, loadConsumerRegistry } from "./consumer";
import { validateDraftHooks } from "../draft-hooks";
import { checkFlows } from "../flow-check";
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

it("validates and runs an independent consumer through public exports with fake ports", async () => {
  const root = await fixture();
  expect(await checkFlows(root, { root, lint: false })).toMatchObject({ failed: false });
  const worker = join(root, "hooks/workspace.ts");
  await writeFile(
    worker,
    (await readFile(worker, "utf8")) +
      '\nif (process.env.PRIVATE_TOKEN) throw new Error("Host credentials inherited");'
  );
  const [document] = await loadFlowDocuments(root);
  const runtime = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
  const executor = new FakeExecutor();
  const store = new MemoryRunStore();
  const stage = new FakeStage();
  const result = await runFlow(compile(document!.flow), {
    hooks: new FileHookRunner({ root, hostEnv: { PRIVATE_TOKEN: "host-only-fixture-secret" } }),
    executor,
    runtime,
    store,
    connectStage: () => stage,
    placement: "local-host",
    clock: new FakeClock(),
    ids: { next: () => "example-run" },
    leases: {
      acquire: async () => {
        throw new Error("No lease requested");
      },
      release: async () => {},
    },
    target: { url: "https://example.test" },
    brief: { qaMd: "Independent fixture" },
    artifacts: () => ({ type: "directory", path: root }),
    eventGraceMs: 0,
  });
  expect(result.verdict).toBe("passed");
  expect(result.runs).toHaveLength(1);
  expect(JSON.stringify([result, runtime.sessions, stage])).not.toContain(
    "host-only-fixture-secret"
  );
  expect(executor.handles[0]!.disposed).toBe(true);
});

it("validates manifest names without importing registry code or touching credentials", async () => {
  const root = await fixture();
  await writeFile(join(root, "hooks/registry.ts"), 'throw new Error("private-factory-error");');
  await expect(
    validateDraftHooks(root, { setup: [{ hook: "fixture.seed" }] })
  ).resolves.toBeUndefined();
  await expect(loadConsumerRegistry(root)).rejects.toThrow(
    /^Cannot initialize consumer hook registry$/
  );
});

it("rejects duplicates, unknown hooks and a manifest/runtime mismatch explicitly", async () => {
  const root = await fixture();
  await expect(validateDraftHooks(root, { setup: [{ hook: "absent.ready" }] })).rejects.toThrow(
    "Suite hook is not registered: absent.ready"
  );
  const manifest = JSON.parse(await readFile(join(root, "hooks/registry.json"), "utf8"));
  await writeFile(
    join(root, "hooks/registry.json"),
    JSON.stringify({ ...manifest, hooks: ["fixture.seed", "fixture.seed"] })
  );
  await expect(consumerManifest(root)).rejects.toThrow("Duplicate hook name: fixture.seed");
  await writeFile(
    join(root, "hooks/registry.json"),
    JSON.stringify({ ...manifest, hooks: ["fixture.other"] })
  );
  await expect(loadConsumerRegistry(root)).rejects.toThrow("does not match its manifest");
});

it("rejects registry modules that escape the consumer root", async () => {
  const root = await fixture();
  await rm(join(root, "hooks/registry.ts"));
  await symlink(
    fileURLToPath(new URL("./api.ts", import.meta.url)),
    join(root, "hooks/registry.ts")
  );
  await expect(consumerManifest(root)).rejects.toThrow("inside the hooks directory");
});

it("does not provide implicit product hooks in an empty registry", () => {
  const registry = new HookRegistry();
  expect(registry.names()).toEqual([]);
  expect(registry.services.signIn).toBeUndefined();
});

it("rejects an escaped manifest and reports a missing registry module safely", async () => {
  const root = await fixture();
  const manifest = join(root, "hooks/registry.json");
  await rm(manifest);
  await symlink(fileURLToPath(new URL("../../package.json", import.meta.url)), manifest);
  await expect(consumerManifest(root)).rejects.toThrow("inside the hooks directory");
  await rm(manifest);
  await writeFile(
    manifest,
    JSON.stringify({ module: "./absent.ts", exportName: "createRegistry", hooks: [] })
  );
  await expect(consumerManifest(root)).rejects.toThrow(/^Cannot read consumer registry module$/);
});
