import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compile } from "@corvo/qa-engine";
import { loadFlow, loadFlows } from "./flow-loader";

const fixture = new URL("../fixtures/flows/", import.meta.url);
const roots: string[] = [];
async function project() {
  const root = await mkdtemp(join(tmpdir(), "qa-flow-"));
  roots.push(root);
  await mkdir(join(root, "suites", "smoke"), { recursive: true });
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const valid =
  "key: demo\nname: 範例\nstory: 訪客看頁面\nactors:\n  visitor: { views: [web] }\nviews:\n  web: { surface: web }\nsteps:\n  - do: 看頁面\n    expect:\n      - web.url: { matches: / }\n";

describe("flow loader", () => {
  it("records the enclosing suite and all its covering flows from a single flow load", async () => {
    const root = await project();
    const dir = join(root, "suites/smoke");
    const file = join(dir, "demo.flow.yaml");
    await writeFile(
      join(dir, "_suite.yaml"),
      'acceptance: [{id: report, text: "Show the full report", source: "urn:report:1"}]\n'
    );
    await writeFile(file, valid + "covers: [report]\n");
    await writeFile(
      join(dir, "another.flow.yaml"),
      valid.replace("key: demo", "key: another") + "covers: [report]\n"
    );
    const brokenYaml = join(dir, "broken.flow.yaml");
    const brokenTypeScript = join(dir, "broken.flow.ts");
    await writeFile(brokenYaml, "key: [\n");
    await writeFile(
      brokenTypeScript,
      'import { defineFlow } from "@corvo/qa-engine";\nexport default defineFlow({ key: makeKey() });\n'
    );
    await mkdir(join(dir, "nested"));
    await writeFile(
      join(dir, "nested/_suite.yaml"),
      "acceptance: [{id: report, text: Different scope}]\n"
    );
    await writeFile(
      join(dir, "nested/demo.flow.yaml"),
      valid.replace("key: demo", "key: nested") + "covers: [report]\n"
    );
    expect(compile(await loadFlow(file, root))).toMatchObject({
      covers: ["report"],
      acceptance: {
        source: "suites/smoke/_suite.yaml",
        criteria: [{ id: "report", text: "Show the full report", source: "urn:report:1" }],
        flows: [
          { flow: "another", covers: ["report"] },
          { flow: "demo", covers: ["report"] },
        ],
      },
    });
    await expect(loadFlow(brokenYaml, root)).rejects.toThrow(/broken\.flow\.yaml:\d+:\d+/);
    await expect(loadFlow(brokenTypeScript, root)).rejects.toThrow(
      "key: declarative flows only accept literals"
    );
    await writeFile(file, valid + "covers: [undefined]\n");
    await expect(loadFlow(file, root)).rejects.toThrow(
      'covers[0]: unknown acceptance id "undefined"'
    );
    await writeFile(
      join(dir, "_suite.yaml"),
      "acceptance: [{id: report, text: A}, {id: report, text: B}]\n"
    );
    await expect(loadFlow(file, root)).rejects.toThrow(
      'acceptance[1].id: duplicate acceptance id "report"'
    );
  });

  it("applies tier budgets before config, suite and flow overrides", async () => {
    const root = await project();
    await writeFile(
      join(root, "config.yaml"),
      "budgets: { T1: { actions: 80, minutes: 5, usd: 1 }, T2: { actions: 160, minutes: 10, usd: 2 } }\ndefaults: { tier: T1 }\n"
    );
    await writeFile(join(root, "suites/smoke/_suite.yaml"), "budget: { minutes: 7 }\n");
    const file = join(root, "suites/smoke/demo.flow.yaml");
    await writeFile(file, valid + "tier: T2\nbudget: { actions: 20 }\n");
    expect((await loadFlow(file, root)).budget).toEqual({ actions: 20, minutes: 7, usd: 2 });
  });

  it.each(["changelog", "single-alert", "group-binding"])("loads the %s example", async (name) => {
    const root = await project();
    const file = join(root, "suites", "smoke", `${name}.flow.yaml`);
    await writeFile(file, await readFile(new URL(`${name}.flow.yaml`, fixture)));
    expect((await loadFlow(file, root)).story).not.toBe("");
  });

  it.each([
    [valid.replace("story: 訪客看頁面\n", ""), ":1:1 story:"],
    [
      valid.replace("web.url", "web.urll"),
      ":11:9 steps[0].expect[0]: unknown expect type web.urll",
    ],
    [
      valid.replace("surface: web", "surface: typo"),
      ":7:19 views.web.surface: unknown surface typo",
    ],
    [valid.replace("訪客看頁面", "'{{vars.x'"), ":3:8 story: invalid {{…}}"],
    [valid.replace("matches: /", "matches: 42"), ":11:29 steps[0].expect[0].web.url.matches:"],
  ])("reports file, line, column and field path", async (source, expected) => {
    const root = await project();
    const file = join(root, "suites", "smoke", "broken.flow.yaml");
    await writeFile(file, source);
    await expect(loadFlow(file, root)).rejects.toThrow(`broken.flow.yaml${expected}`);
  });

  it("merges all layers and reports errors from the file that supplied a default", async () => {
    const root = await project();
    await writeFile(
      join(root, "config.yaml"),
      "defaults:\n  budget: { actions: 80, minutes: 12 }\n  tags: [config]\n"
    );
    await writeFile(
      join(root, "suites/smoke/_suite.yaml"),
      "budget: { actions: 40 }\ntags: [suite]\nviews:\n  unused: { surface: typo }\n"
    );
    const file = join(root, "suites/smoke/demo.flow.yaml");
    await writeFile(file, valid + "budget: { minutes: 6 }\n");
    await expect(loadFlow(file, root)).rejects.toThrow(
      "_suite.yaml:4:22 views.unused.surface: unknown surface typo"
    );
    await writeFile(
      join(root, "suites/smoke/_suite.yaml"),
      "budget: { actions: 40 }\ntags: [suite]\n"
    );
    expect(await loadFlow(file, root)).toMatchObject({
      budget: { actions: 40, minutes: 6 },
      tags: ["suite"],
    });
  });

  it("validates defaults before override and retains config positions", async () => {
    const root = await project();
    await writeFile(join(root, "config.yaml"), "defaults:\n  budget: { actions: nope }\n");
    const file = join(root, "suites/smoke/demo.flow.yaml");
    await writeFile(file, valid + "budget: { actions: 10 }\n");
    await expect(loadFlow(file, root)).rejects.toThrow("config.yaml:2:22 defaults.budget.actions:");
  });

  it("validates config even when no flows exist", async () => {
    const root = await project();
    await writeFile(join(root, "config.yaml"), "defaults:\n  tier: typo\n");
    await expect(loadFlows(root)).rejects.toThrow("config.yaml:2:9 defaults.tier:");
  });

  it("parses declarative TypeScript without executing it and retains its positions", async () => {
    const root = await project();
    const file = join(root, "suites/smoke/demo.flow.ts");
    const source = `import { defineFlow } from "@corvo/qa-engine";\nexport default defineFlow({\n  key: "demo", name: "範例", story: "訪客",\n  actors: { visitor: { views: ["web"] } },\n  views: { web: { surface: "web" } },\n  steps: [{ do: "看頁面", expect: [{ "web.urll": { matches: "/" } }] }],\n});\n`;
    await writeFile(file, source);
    await expect(loadFlow(file, root)).rejects.toThrow(
      "demo.flow.ts:6:33 steps[0].expect[0]: unknown expect type web.urll"
    );
    await writeFile(file, source.replace("web.urll", "web.url"));
    expect((await loadFlow(file, root)).key).toBe("demo");
    await writeFile(file, source.replace('story: "訪客"', "story: process.exit(1)"));
    await expect(loadFlow(file, root)).rejects.toThrow(
      "story: declarative flows only accept literals"
    );
    await writeFile(file, source.replace('story: "訪客"', "async run() {}"));
    await expect(loadFlow(file, root)).rejects.toThrow("story:");
  });

  it.each(["story: [", "key: a\nkey: b", "story: !unknown x", "story: &a [*a]"])(
    "rejects malformed or unsafe YAML with positions",
    async (source) => {
      const root = await project();
      const file = join(root, "broken.flow.yaml");
      await writeFile(file, source);
      await expect(loadFlow(file, root)).rejects.toThrow(/broken\.flow\.yaml:\d+:\d+/);
    }
  );

  it("discovers flows deterministically, ignores other files, and rejects duplicate keys", async () => {
    const root = await project();
    await writeFile(join(root, "suites/smoke/b.flow.yaml"), valid.replace("key: demo", "key: b"));
    await writeFile(join(root, "suites/smoke/a.flow.yaml"), valid.replace("key: demo", "key: a"));
    await writeFile(join(root, "suites/smoke/notes.yaml"), "not a flow");
    expect((await loadFlows(root)).map((flow) => flow.key)).toEqual(["a", "b"]);
    await writeFile(join(root, "suites/smoke/b.flow.yaml"), valid.replace("key: demo", "key: a"));
    await expect(loadFlows(root)).rejects.toThrow("b.flow.yaml:1:6 key: duplicate flow key a");
  });
});

describe("review regressions", () => {
  it("checks duplicate keys across the root when selecting a subdirectory", async () => {
    const root = await project();
    await mkdir(join(root, "suites/other"));
    await writeFile(join(root, "suites/smoke/a.flow.yaml"), valid);
    await writeFile(join(root, "suites/other/b.flow.yaml"), valid);
    await expect(loadFlows(root, join(root, "suites/smoke"))).rejects.toThrow(
      "duplicate flow key demo"
    );
  });

  it("returns only flows in the requested subdirectory", async () => {
    const root = await project();
    await writeFile(join(root, "suites/smoke/a.flow.yaml"), valid);
    await writeFile(join(root, "outside.flow.yaml"), valid.replace("key: demo", "key: outside"));
    expect((await loadFlows(root, join(root, "suites/smoke"))).map((flow) => flow.key)).toEqual([
      "demo",
    ]);
  });

  it.each([
    [valid + "budjet: { actions: 5 }\n", ":12:1 $:"],
    [valid + "budget: { actons: 5 }\n", ":12:11 budget:"],
  ])("points unknown fields at their key", async (content, location) => {
    const root = await project();
    const file = join(root, "bad-key.flow.yaml");
    await writeFile(file, content);
    await expect(loadFlow(file, root)).rejects.toThrow(`bad-key.flow.yaml${location}`);
  });

  it.each([
    [
      valid
        .replace("name: 範例", "name: &title 範例")
        .replace("story: 訪客看頁面", "story: *title"),
      ":3:8 $: YAML aliases are not supported",
    ],
    [valid.replace("story: 訪客看頁面", "story: !custom text"), ":3:8 $:"],
  ])("points rejected YAML nodes at their actual location", async (content, location) => {
    const root = await project();
    const file = join(root, "bad-node.flow.yaml");
    await writeFile(file, content);
    await expect(loadFlow(file, root)).rejects.toThrow(`bad-node.flow.yaml${location}`);
  });

  it.each([
    "",
    'import {} from "@corvo/qa-engine";\n',
    'import { type defineFlow } from "@corvo/qa-engine";\n',
  ])("requires the defineFlow import", async (prefix) => {
    const root = await project();
    const file = join(root, "missing-import.flow.ts");
    await writeFile(
      file,
      prefix +
        'export default defineFlow({ key: "demo", name: "範例", story: "訪客", actors: { visitor: {} }, views: {}, steps: [{ do: "看頁面" }] });'
    );
    await expect(loadFlow(file, root)).rejects.toThrow("required import:");
  });

  it.each(["empty", "shadowed"])("validates the %s suite before loading flows", async (kind) => {
    const root = await project();
    await writeFile(join(root, "suites/smoke/a.flow.yaml"), valid);
    if (kind === "empty") {
      await mkdir(join(root, "suites/empty"));
      await writeFile(join(root, "suites/empty/_suite.yaml"), "tier: typo");
    } else {
      await writeFile(join(root, "suites/_suite.yaml"), "tier: typo");
      await writeFile(join(root, "suites/smoke/_suite.yaml"), "tier: T1");
    }
    await expect(loadFlows(root, join(root, "suites/smoke"))).rejects.toThrow(
      "_suite.yaml:1:7 tier:"
    );
  });

  it("rejects an empty selected directory even if the root contains flows", async () => {
    const root = await project();
    await writeFile(join(root, "outside.flow.yaml"), valid);
    await expect(loadFlows(root, join(root, "suites/smoke"))).rejects.toThrow("no flows found");
  });
});

it("loads an async program in a restricted child and leaves validation inert", async () => {
  const root = await project();
  const file = join(root, "program.flow.ts");
  await writeFile(
    file,
    `import { defineFlow } from "@corvo/qa-engine";
export default defineFlow({key: "program", name: "Program", story: "Read a page", actors: {alice: {}}, views: {},
  async run({alice}) { const text: string = "Hello"; await alice.do(text); }
});`
  );
  const flow = await loadFlow(file, root);
  const calls: string[] = [];
  await flow.run!({
    signal: new AbortController().signal,
    expect: {},
    together: async () => [],
    alice: {
      do: async (text: string) => {
        calls.push(text);
      },
    },
  } as never);
  expect(calls).toEqual(["Hello"]);
});

it.each([
  'import { app } from "../../apps/web/src/app";',
  'import { db } from "../../packages/db";',
  'await import("../../apps/web/src/app");',
  'require("../../packages/db");',
  '(require)("node:fs");',
  'const r = require; r("node:fs");',
  'process.getBuiltinModule("node:fs");',
  'process["getBuiltinModule"]("node:fs");',
  'eval("1 + 1");',
  '(eval)("1 + 1");',
  "const evaluate = eval;",
  'new Function("return 1")();',
  "const Construct = Function;",
  "await import(process.env.PRODUCT_MODULE);",
  'type Db = import("../../packages/db").Db;',
])("rejects syntax disallowed by flow lint, without implying isolation: %s", async (access) => {
  const root = await project();
  const file = join(root, "blackbox.flow.ts");
  const top = access.startsWith("import ");
  await writeFile(
    file,
    `import { defineFlow } from "@corvo/qa-engine";
${top ? access : ""}
export default defineFlow({key: "program", name: "Program", story: "Black box", actors: {alice: {}}, views: {},
  async run() { ${top ? "" : access} }
});`
  );
  await expect(loadFlow(file, root)).rejects.toThrow(/lint rule/);
});
