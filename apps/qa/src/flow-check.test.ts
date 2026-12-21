import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { checkFlows } from "./flow-check";
import matcher from "../problem-matcher.json" with { type: "json" };

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function project() {
  const root = await mkdtemp(join(tmpdir(), "qa-check-"));
  roots.push(root);
  return root;
}
const valid =
  "key: demo\nname: Demo\nstory: A visitor reads changes before deciding to sign up.\nactors: { visitor: {} }\nviews: {}\nsteps: [{ do: Read, expect: [{ web.visible: { text: Changes } }] }]\n";

it("compiles directory selections and retains every compilation diagnostic", async () => {
  const root = await project();
  await writeFile(
    join(root, "a.flow.yaml"),
    valid.replace("visitor: {}", "visitor: { kind: system, count: 2 }, user: {}")
  );
  await writeFile(
    join(root, "b.flow.yaml"),
    valid
      .replace("key: demo", "key: other")
      .replace("visitor: {}", "visitor: { kind: system, count: 3 }, user: {}")
  );
  const result = await checkFlows(root, { lint: false, root });
  expect(result.failed).toBe(true);
  expect(result.diagnostics).toHaveLength(2);
  expect(result.diagnostics[0]).toMatch(/a.flow.yaml:4:\d+ compile actors.visitor.count:/);
  expect(result.diagnostics[1]).toMatch(/b.flow.yaml:4:\d+ compile actors.visitor.count:/);
});
it("rejects steps the conductor cannot run", async () => {
  const root = await project();
  await writeFile(
    join(root, "a.flow.yaml"),
    valid
      .replace("visitor: {}", "visitor: {}, ops: { kind: system }")
      .replace("steps: [{ do: Read,", "steps: [{ id: fire, actor: ops, run: testapp.break(),")
  );
  const result = await checkFlows(root, { lint: false, root });
  expect(result.failed).toBe(true);
  expect(result.diagnostics).toEqual([
    expect.stringMatching(
      /a\.flow\.yaml:6:\d+ compile steps\[0\]\.actor: step fire runs on system actor ops; the conductor does not support steps on system actors yet$/
    ),
    expect.stringMatching(
      /a\.flow\.yaml:6:\d+ compile steps\[0\]\.run: step fire uses run; the conductor does not support run yet$/
    ),
  ]);
});
it("collects schema, YAML and compilation errors across files in one pass", async () => {
  const root = await project();
  await writeFile(
    join(root, "a.flow.yaml"),
    valid.replace("views: {}", "views: { web: { surface: typo } }")
  );
  await writeFile(
    join(root, "b.flow.yaml"),
    valid
      .replace("key: demo", "key: b")
      .replace("visitor: {}", "visitor: { kind: system, count: 2 }, user: {}")
  );
  await writeFile(join(root, "c.flow.yaml"), "key: [");
  const result = await checkFlows(root, { lint: false, root });
  expect(result.failed).toBe(true);
  expect(result.diagnostics).toHaveLength(3);
  expect(result.diagnostics).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/a.flow.yaml:\d+:\d+ schema .*unknown surface typo/),
      expect.stringMatching(/b.flow.yaml:\d+:\d+ compile actors.visitor.count:/),
      expect.stringMatching(/c.flow.yaml:\d+:\d+ schema /),
    ])
  );
  expect(result.summary).toBe("validation failed with 3 errors");
});
it("retains config and suite positions through compilation and lint", async () => {
  const root = await project();
  const file = join(root, "demo.flow.yaml");
  await writeFile(file, valid);
  await writeFile(
    join(root, "config.yaml"),
    "defaults:\n  actors:\n    visitor: { kind: system, count: 2 }\n    user: {}\n"
  );
  expect((await checkFlows(file, { lint: false, root })).diagnostics).toEqual([
    expect.stringContaining("config.yaml:3:37 compile defaults.actors.visitor.count:"),
  ]);
  await writeFile(join(root, "config.yaml"), "defaults:\n  tier: T1\n  budget: {}\n");
  expect((await checkFlows(file, { lint: true, root })).diagnostics).toEqual([
    expect.stringContaining("config.yaml:3:11 smoke-budget defaults.budget:"),
  ]);
  await writeFile(
    join(root, "_suite.yaml"),
    "budget: { minutes: 2 }\nexpect_always: [{ web.no_console_errors: {} }]\n"
  );
  await writeFile(
    file,
    valid.replace(
      "steps: [{ do: Read, expect: [{ web.visible: { text: Changes } }] }]",
      "steps: [{ do: Read }]"
    )
  );
  expect(await checkFlows(file, { lint: true, strict: true, root })).toMatchObject({
    failed: false,
    diagnostics: [],
  });
});
it("retains declarative TypeScript positions without evaluating the flow or run and hooks", async () => {
  const root = await project();
  await mkdir(join(root, "hooks"));
  await writeFile(
    join(root, "hooks/fixture.ts"),
    `throw new Error("must not execute"); export const unused = () => {};`
  );
  const file = join(root, "demo.flow.ts");
  await writeFile(
    file,
    `import { defineFlow } from "@corvo/qa-engine";
export default defineFlow({
 key: "demo", name: "Demo", story: "A visitor reads changes before deciding to sign up.",
 actors: { visitor: { kind: "system", count: 2 }, user: {} }, views: {}, steps: [{ do: "throw new Error('must not run')" }],
 setup: [{ hook: "fixture.unused" }], teardown: [{ hook: "fixture.unused" }]
});`
  );
  expect((await checkFlows(file, { lint: false, root })).diagnostics[0]).toContain(
    "demo.flow.ts:4:46 compile actors.visitor.count:"
  );
  await writeFile(file, (await readFile(file, "utf8")).replace("count: 2", "count: 1"));
  expect(await checkFlows(file, { lint: false, root })).toMatchObject({
    failed: false,
    diagnostics: [],
  });
  await writeFile(
    file,
    (await readFile(file, "utf8")).replace(
      'story: "A visitor reads changes before deciding to sign up."',
      'story: (() => { throw new Error("must not evaluate"); })()'
    )
  );
  await expect(checkFlows(file, { lint: false, root })).rejects.toThrow(
    "schema story: declarative flows only accept literals"
  );
});
it("checks only selected flows with strict lint", async () => {
  const root = await project();
  await mkdir(join(root, "selected"));
  await writeFile(join(root, "selected/good.flow.yaml"), valid);
  await writeFile(
    join(root, "bad.flow.yaml"),
    valid
      .replace("key: demo", "key: bad")
      .replace("visitor: {}", "visitor: { kind: system, count: 2 }, user: {}")
  );
  expect(await checkFlows(join(root, "selected"), { root, lint: true, strict: true })).toEqual({
    failed: false,
    diagnostics: [],
    summary: "linted 1 flows, 0 warnings",
  });
});
it.each([
  ["story-length", "warning"],
  ["step-intent", "warning"],
  ["prefer-expect", "warning"],
  ["require-expect", "warning"],
  ["smoke-budget", "warning"],
  ["schema", "error"],
  ["compile", "error"],
])("annotates %s with %s severity", (rule, severity) => {
  const matches = matcher.problemMatcher.filter((entry) =>
    new RegExp(entry.pattern[0].regexp).test(`apps/qa/example.flow.yaml:12:7 ${rule} Message.`)
  );
  expect(matches).toHaveLength(1);
  expect(matches[0].severity).toBe(severity);
  expect(
    new RegExp(matches[0].pattern[0].regexp)
      .exec(`apps/qa/example.flow.yaml:12:7 ${rule} Message.`)
      ?.slice(1)
  ).toEqual(["apps/qa/example.flow.yaml", "12", "7", rule, "Message."]);
});
it.each(["x.ts:3:4 error TS2304: foo", "src/a.ts:12:5 no-unused-vars Something"])(
  "ignores unrelated tool output %s",
  (line) => {
    expect(
      matcher.problemMatcher.some((entry) => new RegExp(entry.pattern[0].regexp).test(line))
    ).toBe(false);
  }
);

it.each([
  ["await visitor.tool('view_list', {})", true],
  ["await visitor.do('Read the page')", false],
  ["await expect.http.status({url:'http://example.test', equals:200})", false],
])("lints program source without evaluating it: %s", async (body, failed) => {
  const root = await project();
  const file = join(root, "program.flow.ts");
  await writeFile(
    file,
    `import { defineFlow } from "@corvo/qa-engine";
export default defineFlow({
 key: "demo", name: "Demo", story: "A visitor checks the page before deciding to sign up.",
 actors: { visitor: {} }, views: {},
 async run({visitor, expect}) { throw new Error("must not execute"); ${body}; }
});`
  );
  const result = await checkFlows(file, { lint: true, strict: true, root });
  expect(result.failed).toBe(failed);
  expect(result.diagnostics).toHaveLength(failed ? 1 : 0);
  if (failed) expect(result.diagnostics[0]).toContain("require-expect");
});
