import { readFile } from "node:fs/promises";
import { flowSchema, type FlowSpec } from "@corvo/qa-engine";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { lintFlow } from "./flow-lint";

const valid = (): FlowSpec =>
  flowSchema.parse({
    key: "demo",
    name: "Demo",
    story: "As a visitor I want to read the latest changes so I can decide whether to sign up.",
    tier: "T1",
    budget: { actions: 20 },
    actors: { visitor: {} },
    views: {},
    steps: [{ do: "Read the latest changes", expect: [{ "web.visible": { text: "Changes" } }] }],
  });

it("accepts a flow with a story, intent, deterministic expectations and smoke budget", () => {
  expect(lintFlow(valid())).toEqual([]);
});
it.each([
  ["tiny", true],
  ["a".repeat(19), true],
  ["a".repeat(20), false],
  ["人".repeat(20), false],
  ["😀".repeat(10), true],
])("checks story length for %s", (story, warned) => {
  expect(lintFlow({ ...valid(), story }).some((w) => w.rule === "story-length")).toBe(warned);
});
it.each([
  ["Click #submit", true],
  ["Click `.submit-button`", true],
  ["Use class .submit-button", true],
  ["Click button[type=submit]", true],
  ["Click div > button", true],
  ["Use CSS selector button", true],
  ["Click button:nth-child(2)", true],
  ["Click the second button", true],
  ["Click the 3rd button", true],
  ["點第三個按鈕", true],
  ["點第 2 個按鈕", true],
  ["Read the latest changes", false],
  ["Open https://example.com", false],
  ["Read version 1.2.3", false],
  ["Open the settings page", false],
  ["Send an alert to #general", false],
  ["Open Settings > Billing and view invoices", false],
  ["Open issue #123 and read it", false],
  ["Open the site's .com landing page", false],
  ["Check items[0] in the list", false],
  ["Open the menu (File > Save)", false],
  ["Click .submit-button", false],
  ["Click div>button", true],
  ["Click .panel > button", true],
  ["Click input[disabled]", true],
])("checks intent detail in %s", (instruction, warned) => {
  const flow = valid();
  flow.steps[0].do = instruction;
  expect(lintFlow(flow).some((w) => w.rule === "step-intent")).toBe(warned);
});
it("checks actor-specific instructions at their field path", () => {
  const flow = valid();
  flow.steps[0].do = { visitor: "Click #submit" };
  expect(lintFlow(flow)).toContainEqual(
    expect.objectContaining({ rule: "step-intent", path: ["steps", 0, "do", "visitor"] })
  );
});
it.each([
  ["The URL matches /changelog", true],
  ["網址是 /changelog", true],
  ["The page contains the text 'Welcome'", true],
  ["畫面顯示固定文字「已儲存」", true],
  ["The summary explains why the database timed out", false],
  ["The URL is correct and the summary explains the incident", false],
  ["The text explains why the database timed out", false],
  ["The screenshot is readable and relevant", false],
])("suggests expect only for deterministic judge %s", (judge, warned) => {
  const flow = valid();
  flow.steps[0].judge = judge;
  expect(lintFlow(flow).some((w) => w.rule === "prefer-expect")).toBe(warned);
});
it("requires at least one deterministic expectation, including expect_always", () => {
  const flow = valid();
  flow.steps = [{ do: "Read the changes", judge: "The changes are useful" }];
  expect(lintFlow(flow)).toContainEqual(
    expect.objectContaining({ rule: "require-expect", path: ["steps"] })
  );
  flow.expect_always = [{ "web.no_console_errors": {} }];
  expect(lintFlow(flow)).toEqual([]);
});
it.each([
  ["T1", undefined, true],
  ["T1", {}, true],
  ["T1", { actions: 20 }, false],
  ["T1", { minutes: 2 }, false],
  ["T2", undefined, false],
] as const)("checks smoke budget %s %j", (tier, budget, warned) => {
  expect(lintFlow({ ...valid(), tier, budget }).some((w) => w.rule === "smoke-budget")).toBe(
    warned
  );
});
it("flags the manual's feature example and accepts its user journey", async () => {
  const manual = await readFile(new URL("../docs/manual.md", import.meta.url), "utf8");
  function example(marker: string): FlowSpec {
    const yaml = manual.split(marker)[1].split("```yaml\n")[1].split("```")[0];
    return flowSchema.parse({ ...valid(), ...parse(yaml) });
  }
  expect(lintFlow(example("照著功能寫：")).map((w) => w.rule)).toContain("require-expect");
  expect(lintFlow(example("照著使用者的旅程寫："))).toEqual([]);
});

it.each([
  ['await alice.tool("view_list", {});', true],
  ['// expect.web.visible({text: "Ready"})\n await alice.tool("view_list", {});', true],
  ['const text = "expect.web.visible";', true],
  ['await expect.web.visible({text: "Ready"});', false],
  ['await ctx.expect.http.status({url: "http://example.test", equals: 200});', false],
  ['await alice.do("Check the page");', false],
])("checks program expectations without executing: %s", (body, warned) => {
  const flow = flowSchema.parse({ ...valid(), steps: undefined, run: async () => {} });
  const warnings = lintFlow(flow, `async function run() { ${body} }`);
  expect(warnings.some((w) => w.rule === "require-expect" && w.path[0] === "run")).toBe(warned);
});
