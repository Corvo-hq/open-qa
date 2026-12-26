import { mkdtemp, readFile, writeFile, copyFile, mkdir, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { it, expect } from "vitest";
import { runCommand } from "../run-command";
import { FileRunStore } from "../adapters/file-run-store";
import { scriptedRuntime } from "../../examples/local-web/run";
import { startApp } from "../../examples/local-web/server";
import { exportPlaywright } from "./export";
import { verifyPlaywright } from "./verify";
import { inspectSpec } from "./inspect";
import { actionsForStep } from "./actions";
import type { RunEvent } from "@corvo/qa-engine/protocol";

it("records the example in Chromium, exports without a model in CI, and detects omitted navigation", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-export-"));
  const app = await startApp();
  try {
    const flow = join(root, "help.flow.yaml");
    await copyFile(
      new URL("../../examples/local-web/playwright/help.flow.yaml", import.meta.url),
      flow
    );
    await writeFile(
      join(root, "config.yaml"),
      `projectId: workshop\ntimeZone: UTC\ntargets:\n  local:\n    url: ${app.url}\n    allow: [127.0.0.1]\n`
    );
    const runtime = scriptedRuntime([
      [
        {
          kind: "tool_call",
          id: "heading",
          tool: "web_wait_for",
          args: { view: "page", text: "Workshop help" },
        },
        {
          kind: "tool_call",
          id: "done",
          tool: "step_done",
          args: { note: "The heading and guide are visible", mismatch: "" },
        },
        { kind: "turn_end", reason: "done" },
      ],
    ]);
    expect(
      await runCommand(
        flow,
        { root, recordPlaywright: true, retries: 0 },
        { runtime, output: () => {} }
      )
    ).toBe(0);
    const store = new FileRunStore(root);
    const [run] = await store.listRuns();
    const events = await store.readEvents(run!.run.id);
    const action = events.find((e) => e.kind === "action" && e.tool === "web_wait_for");
    expect(action).toMatchObject({
      ok: true,
      data: {
        locator: { frame: "main", href: null, count: 1, landmark: { role: "main" } },
        arrivedUrl: app.url + "/workshop-help",
      },
    });
    const model = {
      complete: async () => ({
        source: "synthetic",
        text: JSON.stringify({
          steps: [
            {
              id: "help",
              title: "Check the guide",
              assertions: [
                {
                  requirements: ["story.1", "help.1"],
                  after: 0,
                  target: "locator",
                  locator: [{ by: "role", role: "heading", name: "Workshop help" }],
                  matcher: "visible",
                },
                {
                  requirements: ["help.2"],
                  after: action!.seq,
                  target: "locator",
                  locator: [{ by: "role", role: "link", name: "Read the guide" }],
                  matcher: "attribute",
                  attribute: "href",
                  value: "/missing-guide",
                },
              ],
            },
          ],
          unmapped: [],
        }),
      }),
    };
    await expect(
      exportPlaywright(
        run!.run.id,
        { root, out: join(root, "bad") },
        {
          complete: async () => ({
            source: "synthetic",
            text: '{"steps":[{"id":"help","title":"Empty","assertions":[]}],"unmapped":[]}',
          }),
        }
      )
    ).rejects.toThrow("Verify the Read the guide");
    const { spec } = await exportPlaywright(run!.run.id, { root, out: join(root, "tests") }, model);
    const second = await exportPlaywright(
      run!.run.id,
      { root, out: join(root, "repeat") },
      {
        complete: async () => {
          throw Error("Cached assertion plan should be reused");
        },
      }
    );
    expect(await readFile(second.spec, "utf8")).toBe(await readFile(spec, "utf8"));
    const mismatch = scriptedRuntime([
      [
        {
          kind: "tool_call",
          id: "report",
          tool: "step_done",
          args: { mismatch: "The guide opens an unrelated page" },
        },
        { kind: "turn_end", reason: "done" },
      ],
    ]);
    expect(
      await runCommand(
        flow,
        { root, recordPlaywright: true, retries: 0 },
        {
          runtime: mismatch,
          reviewer: {
            evaluate: async () => ({
              status: "completed",
              checks: [],
              findings: [],
              reason: "Scripted review",
            }),
          },
          output: () => {},
        }
      )
    ).not.toBe(0);
    const blocked = (await store.listRuns()).find((r) => r.run.id !== run!.run.id)!;
    expect(blocked.findings).toMatchObject([
      { step: "help", description: "The guide opens an unrelated page" },
    ]);
    await expect(
      exportPlaywright(blocked.run.id, { root, out: join(root, "rejected") }, model)
    ).rejects.toThrow("The guide opens an unrelated page");
    const ordinary = scriptedRuntime([
      [
        {
          kind: "tool_call",
          id: "note",
          tool: "step_done",
          args: { mismatch: "Ordinary run discrepancy" },
        },
        { kind: "turn_end", reason: "done" },
      ],
    ]);
    await runCommand(
      flow,
      { root, retries: 0, replay: "off" },
      { runtime: ordinary, output: () => {} }
    );
    expect(
      (await store.listRuns()).some((r) =>
        r.findings.some((f) => f.description === "Ordinary run discrepancy")
      )
    ).toBe(true);
    await mkdir(join(root, "node_modules"));
    await symlink(
      dirname(fileURLToPath(import.meta.resolve("playwright/package.json"))),
      join(root, "node_modules/playwright"),
      "dir"
    );
    const config = join(root, "playwright.config.ts");
    await writeFile(config, 'export default {testDir:"./tests",expect:{timeout:400}};');
    const { report, summary } = await verifyPlaywright(spec, { config });
    expect(report.passed, summary).toBe(true);
    expect(report.baseline).toHaveLength(3);
    expect(report.assertions.map((r) => [r.kind, r.sensitive])).toEqual([
      ["dom", true],
      ["dom", true],
      ["dom", true],
    ]);
    expect(report.assertions[1]?.requirements).toContain(
      "Verify the Read the guide link points to /missing-guide."
    );
    await writeFile(
      spec,
      'import {test,expect} from "playwright/test";\ntest("independent",async()=>{expect(5).not.toBe(4);});'
    );
    const external = await verifyPlaywright(spec, { config });
    expect(external.report.passed, external.summary).toBe(false);
    expect(external.report.problems.join(" ")).toContain("only inversion");
    expect(external.report.assertions[0]?.kind).toBe("inversion");
    expect(JSON.parse(await readFile(spec + ".verify.json", "utf8")).passed).toBe(false);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90000);

it("rejects exceptions, exclusions, and app response mocks before running the suite", async () => {
  const root = await mkdtemp(join(tmpdir(), "inspect-"));
  try {
    const file = join(root, "unsafe.spec.ts");
    await writeFile(
      file,
      `test("empty",async({page})=>{await page.goto("/")});test.skip("hidden",()=>{});test.fixme("later",()=>{});
      test("mocked",async({page})=>{await page.route("**/*",r=>r.fulfill({body:"ok"}));try { expect(1).toBe(2) } catch {} });`
    );
    expect(inspectSpec(file).problems).toHaveLength(5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects ambiguous locators, legacy evidence and a goto that bypassed a link", () => {
  const step = { id: "help", instruction: "Use the help link.", checks: [] };
  const start = "http://example.test";
  const action = {
    kind: "action",
    by: "agent",
    t: 0,
    ms: 0,
    tool: "web_goto",
    step: "help",
    seq: 1,
    ok: true,
    args: { url: start + "/help" },
    data: { arrivedUrl: start + "/help", linkToDestination: true },
  } as Extract<RunEvent, { kind: "action" }>;
  expect(() => actionsForStep(step, [action], start)).toThrow("bypassed");
  expect(() => actionsForStep(step, [{ ...action, data: {} }], start)).toThrow("re-record");
  expect(() =>
    actionsForStep(
      step,
      [
        {
          ...action,
          tool: "web_click",
          target: { layer: "semantic", role: "link", name: "Help" },
          data: {
            ...action.data,
            locator: { frame: "main", href: "/help", count: 2, landmark: null },
          },
        },
      ],
      start
    )
  ).toThrow("ambiguous");
});

it("preserves text waits, checks explicit destinations and refuses click-then-goto repairs", () => {
  const start = "https://workshop.example/";
  const step = { id: "guide", instruction: "Go directly to /guide.", checks: [] };
  const go = {
    kind: "action",
    by: "agent",
    t: 0,
    ms: 0,
    tool: "web_goto",
    step: "guide",
    seq: 2,
    ok: true,
    args: { url: start + "guide" },
    data: { arrivedUrl: start + "guide", linkToDestination: false },
  } as Extract<RunEvent, { kind: "action" }>;
  const click = {
    ...go,
    seq: 1,
    tool: "web_click",
    args: {},
    target: { layer: "semantic" as const, role: "link", name: "Details" },
    data: {
      arrivedUrl: start + "pricing",
      locator: { count: 1, landmark: null, frame: "main", href: "/pricing" },
    },
  };
  expect(actionsForStep(step, [go], start)[0]?.code[0]).toContain('goto("/guide")');
  expect(() =>
    actionsForStep({ ...step, instruction: "Open Details from the header." }, [go], start)
  ).toThrow("explicit");
  expect(() => actionsForStep(step, [click, go], start)).toThrow("after a click");
  expect(() =>
    actionsForStep(step, [{ ...go, args: { url: start + "/another.example/path" } }], start)
  ).toThrow("outside");
  const wait = {
    ...click,
    tool: "web_wait_for",
    args: { text: "Saved" },
    target: { layer: "semantic" as const, role: "paragraph", name: "" },
  };
  expect(actionsForStep(step, [wait], start)[0]?.code[0]).toContain(
    'getByText("Saved", { exact: true })'
  );
});

it("reports local imports it could not inspect and guarded assertions", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-source-"));
  try {
    const file = join(root, "actions.spec.ts");
    await writeFile(
      file,
      `import {test,expect} from "playwright/test";import "./missing";test("checks",async({page})=>{
      const ok=true; ok && await expect(page).toHaveTitle("Orders"); ok ? await expect(page).toHaveTitle("Orders") : null;
    });`
    );
    const problems = inspectSpec(file).problems;
    expect(problems.filter((p) => p.includes("conditional"))).toHaveLength(2);
    expect(problems.join(" ")).toContain("unresolved import ./missing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps setup projects out of the counts and requires each known broken deployment to turn red", async () => {
  const root = await mkdtemp(join(tmpdir(), "workshop-dependencies-"));
  const app = await startApp();
  const { createServer } = await import("node:http");
  const faulty = createServer((_req, res) => res.end("<h1>Workshop closed</h1>"));
  await new Promise<void>((done) => faulty.listen(0, "127.0.0.1", done));
  const address = faulty.address() as { port: number };
  try {
    await mkdir(join(root, "node_modules"));
    await symlink(
      dirname(fileURLToPath(import.meta.resolve("playwright/package.json"))),
      join(root, "node_modules/playwright"),
      "dir"
    );
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    const spec = join(root, "help.spec.ts"),
      config = join(root, "playwright.config.ts");
    await writeFile(
      join(root, "setup.ts"),
      'import {test} from "playwright/test"; test("prepare",async()=>{});'
    );
    await writeFile(
      config,
      `export default {testDir:".",use:{baseURL:${JSON.stringify(app.url)}},expect:{timeout:500},projects:[
      {name:"setup",testMatch:"setup.ts"},{name:"chromium",dependencies:["setup"],testMatch:"help.spec.ts"}]};`
    );
    await writeFile(
      spec,
      'import {test,expect} from "playwright/test";test("help",async({page})=>{await page.goto("/workshop-help");await expect(page.getByRole("heading")).toHaveText("Workshop help");});'
    );
    const { report } = await verifyPlaywright(spec, {
      config,
      brokenUrl: [`http://127.0.0.1:${address.port}`, app.url],
    });
    expect(report.baseline).toHaveLength(3);
    expect(report.actions.map((a) => a.outcome)).toEqual(["assertion"]);
    expect(report.brokenDeployments.map((b) => b.detected)).toEqual([true, false]);
    expect(report.brokenDeployments.every((b) => b.tests.length === 1 && b.tests[0]!.reached)).toBe(
      true
    );
    expect(report.passed).toBe(false);
  } finally {
    await Promise.all([app.close(), new Promise<void>((done) => faulty.close(() => done()))]);
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
