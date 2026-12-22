import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { CatalogAdapter } from "./catalog-adapter";
import type { LifecycleReader, LifecycleRecord } from "./lifecycle-reader";

const roots: string[] = [];
const context = { principal: "local-owner", projectId: "demo" } as const;
const flow = `key: sign-in
name: Sign in
story: Open the home page
actors:
  reader: { kind: user, views: [browser] }
views:
  browser: { surface: testapp, start: 'https://user:password@example.test/home?token=URL_SENTINEL#secret' }
steps:
  - { id: open, actor: reader, do: Open the home page }
`;
async function fixture(config = "projectId: demo\ndefaults:\n  budget: { actions: 12 }\n") {
  const root = await mkdtemp(join(tmpdir(), "studio-catalog-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), config);
  await mkdir(join(root, "flows"));
  return { root, adapter: new CatalogAdapter(root, "demo") };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
it("isolates broken flows, parses declarative TS without executing it, and merges leaf sources", async () => {
  const { root, adapter } = await fixture();
  await writeFile(join(root, "flows/_suite.yaml"), "budget: { minutes: 2 }\n");
  await writeFile(join(root, "flows/sign-in.flow.yaml"), flow);
  await writeFile(join(root, "flows/broken.flow.yaml"), "name: [SECRET_SENTINEL");
  await writeFile(
    join(root, "flows/evil.flow.ts"),
    'process.env.EVIL = "SECRET_SENTINEL"; export default {};'
  );
  const result = await adapter.catalog(context);
  expect(result.kind).toBe("success");
  if (result.kind !== "success") return;
  expect(result.completeness).toBe("partial");
  expect(result.data.flows).toHaveLength(3);
  const entry = result.data.flows.find((row) => row.key === "sign-in")!;
  expect(entry.definition?.settings).toContainEqual({
    label: "Action budget",
    value: "12",
    source: "config.yaml at defaults.budget.actions",
  });
  expect(entry.definition?.settings).toContainEqual({
    label: "Time budget",
    value: "2 minutes",
    source: "flows/_suite.yaml at budget.minutes",
  });
  expect(entry.definition?.views[0].url).toBe("https://example.test/home");
  expect(JSON.stringify(result)).not.toMatch(/SECRET_SENTINEL|URL_SENTINEL|password/);
  expect(process.env.EVIL).toBeUndefined();
});
it("distinguishes missing catalog, empty definitions and invalid config without leaking diagnostics", async () => {
  const { root, adapter } = await fixture();
  expect(await adapter.catalog(context)).toMatchObject({
    kind: "success",
    data: { state: "available", flows: [] },
  });
  await rm(join(root, "config.yaml"));
  expect(await adapter.catalog(context)).toMatchObject({
    kind: "success",
    data: { state: "missing" },
  });
  await writeFile(join(root, "config.yaml"), "projectId: demo\nsecret: SECRET_SENTINEL");
  expect(await adapter.configuration(context)).toMatchObject({ kind: "error" });
  expect(JSON.stringify(await adapter.configuration(context))).not.toContain("SECRET_SENTINEL");
});
it("rejects wrong scopes, links and oversized files", async () => {
  const { root, adapter } = await fixture();
  await expect(adapter.catalog({ ...context, projectId: "other" })).rejects.toThrow(
    "Project is not accessible"
  );
  await expect(
    adapter.configuration({ ...context, principal: "forged" } as unknown as typeof context)
  ).rejects.toThrow();
  await writeFile(join(root, "flows/huge.flow.yaml"), "x".repeat(262145));
  await symlink(join(root, "config.yaml"), join(root, "flows/link.flow.yaml"));
  const result = await adapter.catalog(context);
  expect(result).toMatchObject({ kind: "success", completeness: "partial" });
  if (result.kind === "success") expect(result.data.flows.every((row) => row.problem)).toBe(true);
});
it("returns only safe configuration fields and sanitized target addresses", async () => {
  const { adapter } = await fixture(`projectId: demo
timeZone: Asia/Taipei
defaults:
  setup: [{ hook: sign-in, params: { password: SECRET_SENTINEL } }]
targets:
  local:
    url: http://localhost:3000
    allow: [localhost]
    prodSafeOnly: true
    systems:
      secrets: { token: SECRET_SENTINEL }
`);
  const result = await adapter.configuration(context);
  expect(result.kind).toBe("success");
  expect(JSON.stringify(result)).not.toMatch(/SECRET_SENTINEL|password|systems|sign-in/);
  expect(result).toMatchObject({
    data: { targets: [{ name: "local", url: "http://localhost:3000/", prodSafeOnly: true }] },
  });
});
it("preserves explicit false target policy sources and isolates a malformed suite", async () => {
  const { root, adapter } = await fixture(
    "projectId: demo\ntargets:\n  local: { url: 'http://localhost:3000', allow: [localhost], prodSafeOnly: false }\n"
  );
  expect(await adapter.configuration(context)).toMatchObject({
    data: {
      targets: [{ prodSafeOnly: false, policySource: "config.yaml at targets.local.prodSafeOnly" }],
    },
  });
  await writeFile(join(root, "flows/good.flow.yaml"), flow);
  await mkdir(join(root, "flows/broken"));
  await writeFile(join(root, "flows/broken/_suite.yaml"), "tier: SECRET_SENTINEL");
  await writeFile(join(root, "flows/broken/bad.flow.yaml"), flow);
  const result = await adapter.catalog(context);
  expect(result).toMatchObject({ kind: "success", completeness: "partial" });
  if (result.kind !== "success") throw Error("Expected catalog");
  expect(result.data.flows.filter((row) => row.definition)).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain("SECRET_SENTINEL");
});
it("projects declarative and program TypeScript without evaluating bodies or serializing code", async () => {
  const { root, adapter } = await fixture();
  const declaration = `key: "ts", name: "TypeScript", story: "Read", actors: { reader: {} }, views: {}`;
  await writeFile(
    join(root, "flows/steps.flow.ts"),
    `import { defineFlow } from "@corvo/qa-engine"; export default defineFlow({${declaration}, steps: [{do: "Read"}]});`
  );
  await writeFile(
    join(root, "flows/program.flow.ts"),
    `import { defineFlow } from "@corvo/qa-engine"; export default defineFlow({${declaration.replace('"ts"', '"program"')}, async run() { process.env.STUDIO_EVALUATED = "SECRET_SENTINEL"; throw Error("SECRET_SENTINEL"); }});`
  );
  const result = await adapter.catalog(context);
  expect(result).toMatchObject({ kind: "success", completeness: "complete" });
  if (result.kind !== "success") throw Error("Expected catalog");
  expect(result.data.flows.map((row) => row.definition?.kind).sort()).toEqual(["program", "steps"]);
  expect(process.env.STUDIO_EVALUATED).toBeUndefined();
  expect(JSON.stringify(result)).not.toMatch(/SECRET_SENTINEL|STUDIO_EVALUATED|process.env/);
});
it("retains recorded history when a definition is deleted and never applies current config to runs", async () => {
  const { root, adapter } = await fixture();
  await writeFile(join(root, "flows/sign-in.flow.yaml"), flow);
  await mkdir(join(root, "runs/old"), { recursive: true });
  await writeFile(
    join(root, "runs/old/run.json"),
    JSON.stringify({
      run: {
        id: "old",
        flow: "sign-in",
        startedAt: 123,
        metadata: { executionSnapshot: { secret: "SECRET_SENTINEL" } },
      },
      eventIndex: { bytes: 0, count: 0, lastSeq: 0, lastT: 0 },
      result: { verdict: "passed", finishedAt: 456 },
    })
  );
  const before = await adapter.catalog(context);
  await rm(join(root, "flows/sign-in.flow.yaml"));
  const after = await adapter.catalog(context);
  if (before.kind !== "success" || after.kind !== "success") throw Error("Expected catalog");
  expect(after.data.flows[0].id).toBe(before.data.flows[0].id);
  expect(after.data.flows[0]).toMatchObject({
    definition: null,
    history: [{ id: "old", startedAt: 123, status: { word: "Passed" } }],
  });
  expect(JSON.stringify(after)).not.toContain("SECRET_SENTINEL");
});
it("ignores hidden run entries and ordinary files without hiding unreadable visible run directories", async () => {
  const { root, adapter } = await fixture();
  await mkdir(join(root, "runs/.hidden"), { recursive: true });
  await writeFile(join(root, "runs/.DS_Store"), "unrelated metadata");
  await writeFile(join(root, "runs/temporary file"), "not a run directory");
  await writeFile(join(root, "runs/valid-id"), "also not a run directory");
  expect(await adapter.catalog(context)).toMatchObject({
    kind: "success",
    completeness: "complete",
    data: { historyPartial: false },
  });
  await mkdir(join(root, "runs/invalid run"));
  expect(await adapter.catalog(context)).toMatchObject({
    kind: "success",
    completeness: "partial",
    data: { historyPartial: true },
  });
  await rm(join(root, "runs/invalid run"), { recursive: true });
  await mkdir(join(root, "runs/unreadable"));
  expect(await adapter.catalog(context)).toMatchObject({
    kind: "success",
    completeness: "partial",
    data: { historyPartial: true },
  });
});
it("excludes reserved data directories only at the QA root and discovers suites with the same names", async () => {
  const { root, adapter } = await fixture();
  const reserved = ["runs", "node_modules", "recordings", "artifacts"];
  for (const name of reserved) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "ignored.flow.yaml"), "invalid root data");
    await mkdir(join(root, "flows", name));
    await writeFile(join(root, "flows", name, "_suite.yaml"), "tier: T1\n");
    await writeFile(
      join(root, "flows", name, "nested.flow.yaml"),
      flow.replace("key: sign-in", `key: ${name}`)
    );
  }
  const result = await adapter.catalog(context);
  expect(result).toMatchObject({ kind: "success", completeness: "complete" });
  if (result.kind !== "success") throw Error("Expected catalog");
  expect(result.data.flows.map((row) => row.key).sort()).toEqual([...reserved].sort());
  for (const row of result.data.flows) {
    expect(row.suite).toBe(`flows/${row.key}`);
    expect(row.definition?.settings).toContainEqual({
      label: "Tier",
      value: "T1",
      source: `flows/${row.key}/_suite.yaml at tier`,
    });
  }
});
it("projects draft status independently of run history and treats drafts directory as draft", async () => {
  const { root, adapter } = await fixture();
  await mkdir(join(root, "flows/drafts"));
  await writeFile(join(root, "flows/drafts/sign-in.flow.yaml"), flow);
  const result = await adapter.catalog(context);
  expect(result).toMatchObject({
    kind: "success",
    data: { flows: [{ definition: { status: "draft" }, history: [] }] },
  });
  await rm(join(root, "flows/drafts"), { recursive: true });
  await writeFile(join(root, "flows/sign-in.flow.yaml"), flow + "status: draft\n");
  expect(await adapter.catalog(context)).toMatchObject({
    kind: "success",
    data: { flows: [{ definition: { status: "draft" } }] },
  });
});
it("shows database lifecycle states and says when the database is not connected", async () => {
  const { root, adapter: files } = await fixture();
  await writeFile(join(root, "flows/sign-in.flow.yaml"), flow);
  await writeFile(join(root, "flows/home.flow.yaml"), flow.replace("key: sign-in", "key: home"));
  await writeFile(join(root, "flows/old.flow.yaml"), flow.replace("key: sign-in", "key: old"));
  await writeFile(
    join(root, "flows/edited.flow.yaml"),
    flow.replace("key: sign-in", "key: edited")
  );
  const revision = createHash("sha256")
    .update(flow.replace("key: sign-in", "key: home"))
    .digest("hex");
  const requested: string[][] = [];
  const reader: LifecycleReader = {
    read: async (projectId, keys) => {
      expect(projectId).toBe("demo");
      requested.push([...keys].sort());
      return new Map<string, LifecycleRecord>([
        ["home", { status: "review", firstRun: { revision } }],
        ["old", { status: "retired", firstRun: null }],
        ["edited", { status: "review", firstRun: { revision: "b".repeat(64) } }],
      ]);
    },
  };
  const statuses = (result: Awaited<ReturnType<CatalogAdapter["catalog"]>>) =>
    result.kind === "success"
      ? Object.fromEntries(result.data.flows.map((row) => [row.key, row.definition?.status]))
      : {};
  const connected = await new CatalogAdapter(root, "demo", reader).catalog(context);
  expect(requested).toEqual([["edited", "home", "old", "sign-in"]]);
  expect(connected).toMatchObject({ kind: "success", data: { lifecycle: "database" } });
  expect(statuses(connected)).toEqual({
    edited: "draft",
    home: "review",
    old: "retired",
    "sign-in": "draft",
  });
  const local = await files.catalog(context);
  expect(local).toMatchObject({ data: { lifecycle: "files" } });
  expect(statuses(local)).toMatchObject({ home: "active", "sign-in": "active" });
  const failing: LifecycleReader = {
    read: async () => {
      throw new Error("postgresql://user:SECRET_SENTINEL@host/db");
    },
  };
  const unavailable = await new CatalogAdapter(root, "demo", failing).catalog(context);
  expect(unavailable).toMatchObject({ kind: "success", data: { lifecycle: "unavailable" } });
  expect(statuses(unavailable)).toMatchObject({ home: "active" });
  expect(JSON.stringify(unavailable)).not.toContain("SECRET_SENTINEL");
});

it.each(["", ", prodSafeOnly: false"])(
  "protects a prod environment even without opt-in %s",
  async (flag) => {
    const { adapter } = await fixture(
      `projectId: demo\ntargets:\n  prod: { url: https://example.test, allow: [example.test]${flag} }\n`
    );
    for (const result of [await adapter.catalog(context), await adapter.configuration(context)]) {
      expect(result).toMatchObject({ data: { targets: [{ name: "prod", prodSafeOnly: true }] } });
    }
  }
);

it("excludes both active and finished charters from flow history", async () => {
  const { root, adapter } = await fixture();
  for (const id of ["active", "finished"]) {
    await mkdir(join(root, "runs", id), { recursive: true });
    await writeFile(
      join(root, "runs", id, "run.json"),
      JSON.stringify({
        run: { id, flow: "Explore help", startedAt: 1, metadata: { mode: "explore" } },
        eventIndex: { lastSeq: 0, lastT: 0, count: 0, bytes: 0 },
        ...(id === "finished" && { exploration: { stop: "steps", finishedAt: 2 } }),
      })
    );
  }
  expect(await adapter.catalog(context)).toMatchObject({
    kind: "success",
    completeness: "complete",
    data: { flows: [] },
  });
});

it.each([
  ["linked", "Cannot read .qa/.env"],
  ["invalid", "Invalid model settings in .qa/.env"],
  ["mismatched", "Invalid model settings in .qa/.env"],
])("retains project and target settings with a %s model environment", async (kind, message) => {
  const { root, adapter } = await fixture(
    "projectId: demo\ntimeZone: Asia/Taipei\ntargets: {local: {url: 'http://localhost', allow: [localhost]}}"
  );
  if (kind === "linked") await symlink("config.yaml", join(root, ".env"));
  else if (kind === "mismatched")
    await writeFile(join(root, ".env"), "QA_MODEL_PROVIDER=openai\nQA_MODEL_ID=opus");
  else await writeFile(join(root, ".env"), "QA_MODEL_PROVIDER=SECRET_SENTINEL");
  const result = await adapter.configuration(context);
  expect(result.kind).toBe("success");
  if (result.kind !== "success") throw new Error("Expected a configuration");
  for (const label of ["Model provider", "Model access", "Model"])
    expect(result.data.settings).toContainEqual({
      label,
      value: expect.stringContaining(message),
      source: ".qa/.env",
    });
  expect(result.data.settings).toContainEqual(
    expect.objectContaining({ label: "Time zone", value: "Asia/Taipei" })
  );
  expect(result.data.targets).toMatchObject([{ name: "local" }]);
  expect(JSON.stringify(result)).not.toContain("SECRET_SENTINEL");
});

it("checks the inherited environment model against the effective project provider", async () => {
  const { root, adapter } = await fixture(
    "projectId: demo\ndefaults: {modelSettings: {provider: openai}}\n"
  );
  await writeFile(join(root, ".env"), "QA_MODEL_ID=gpt-5.6-sol");
  const result = await adapter.configuration(context);
  expect(result).toMatchObject({
    data: {
      settings: expect.arrayContaining([
        expect.objectContaining({ label: "Model provider", value: "OpenAI" }),
        expect.objectContaining({ label: "Model", value: "gpt-5.6-sol" }),
      ]),
    },
  });
});
