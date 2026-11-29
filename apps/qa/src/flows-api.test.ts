import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadFlow,
  loadFlows,
  loadFlowDocument,
  loadFlowDocuments,
  type LoadedFlow,
} from "@corvo/qa/flows";
import { afterEach, expect, it } from "vitest";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-reader-"));
  roots.push(root);
  const suite = join(root, "suites/smoke");
  await mkdir(suite, { recursive: true });
  await writeFile(
    join(root, "config.yaml"),
    "defaults: { budget: { actions: 80, minutes: 12 } }\n"
  );
  await writeFile(join(suite, "_suite.yaml"), "budget: { actions: 40 }\n");
  const file = join(suite, "sample.flow.yaml");
  await writeFile(
    file,
    JSON.stringify({
      key: "reader.sample",
      name: "Reader",
      story: "Synthetic reader",
      actors: { visitor: { views: ["web"] } },
      views: { web: { surface: "web" } },
      steps: [{ do: "Read", expect: [{ "web.url": { matches: "/" } }] }],
      budget: { minutes: 6 },
    })
  );
  return { root, suite, file };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("reads resolved flows and source revisions through the public API", async () => {
  const { root, suite, file } = await fixture();
  const document: LoadedFlow = await loadFlowDocument(file, root);
  expect(document.flow.budget).toEqual({ actions: 40, minutes: 6 });
  expect(document.definitions.flow).toMatchObject({ source: "suites/smoke/sample.flow.yaml" });
  expect(document.definitions.flow.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(document.definitions.suite).not.toBeNull();
  expect(document.definitions.config).not.toBeNull();
  expect(await loadFlow(file, root)).toEqual(document.flow);
  expect((await loadFlows(root, suite)).map((flow) => flow.key)).toEqual(["reader.sample"]);
  expect((await loadFlowDocuments(root, suite)).map((flow) => flow.flow.key)).toEqual([
    "reader.sample",
  ]);
});

it("keeps validation diagnostics at the source location", async () => {
  const { root, file } = await fixture();
  await writeFile(file, "key: reader.invalid\n");
  await expect(loadFlow(file, root)).rejects.toThrow(/sample.flow.yaml:.*name:/);
});

it("retains root-wide identity checks when reading a subtree", async () => {
  const { root, suite, file } = await fixture();
  await writeFile(join(root, "duplicate.flow.yaml"), "key: reader.sample\n");
  await expect(loadFlows(root, suite)).rejects.toThrow("duplicate flow key reader.sample");
  await expect(loadFlow(file, join(root, "outside"))).rejects.toThrow("flow must be inside");
});

it("rejects linked flow files", async () => {
  const { root, file, suite } = await fixture();
  const linked = join(suite, "linked.flow.yaml");
  await symlink(file, linked);
  await expect(loadFlow(linked, root)).rejects.toThrow("symlinks are not supported");
});

it("reads TypeScript program definitions without executing the program", async () => {
  const { root, suite } = await fixture();
  const file = join(suite, "program.flow.ts");
  await writeFile(
    file,
    `import { defineFlow } from "@corvo/qa-engine";
export default defineFlow({ key: "reader.program", name: "Program", story: "Never run while reading",
actors: { visitor: {} }, views: {}, async run() { throw new Error("must not execute"); } });`
  );
  const document = await loadFlowDocument(file, root);
  expect(document.flow.key).toBe("reader.program");
  expect(typeof document.flow.run).toBe("function");
  expect(document.programSource).toContain("must not execute");
});
