import { describe, expect, it } from "vitest";
import { defineFlow, flowSchema, parseFlow, qaConfigSchema, suiteSchema } from "./flow";

const flow = {
  key: "public-site.changelog",
  name: "訪客看 changelog",
  story: "訪客想知道最近改了什麼",
  actors: { visitor: { views: ["web"] } },
  views: { web: { surface: "web", start: "/" } },
  steps: [{ do: "找到 changelog", expect: [{ "web.url": { matches: "/changelog" } }] }],
};

describe("flow schema v1", () => {
  it("validates a declarative flow and applies safe defaults", () => {
    expect(defineFlow(flow)).toBe(flow);
    expect(flowSchema.parse(flow)).toMatchObject({ prod: "never", version: 1 });
  });

  it("merges config, suite and flow recursively, replacing arrays without mutating inputs", () => {
    const config = {
      defaults: { tier: "T2", tags: ["config"], budget: { actions: 80, minutes: 12 } },
    };
    const suite = { tier: "T1", tags: ["suite"], budget: { actions: 40 } };
    const result = parseFlow({ ...flow, budget: { minutes: 6 }, tags: [] }, config, suite);
    expect(result).toMatchObject({ tier: "T1", budget: { actions: 40, minutes: 6 }, tags: [] });
    expect(config.defaults.budget.actions).toBe(80);
    expect(suite.budget).toEqual({ actions: 40 });
  });

  it.each([
    [{ story: undefined }, "story"],
    [{ steps: [{ do: "看頁面", expect: [{ "web.urll": { matches: "/" } }] }] }, "steps.0.expect.0"],
    [{ views: { web: { surface: "sample-weeb" } } }, "views.web.surface"],
    [{ views: { web: { surface: "desktop", isolation: "process" } } }, "views.web.isolation"],
    [{ views: { web: { surface: "testapp", isolation: "context" } } }, "views.web.isolation"],
    [{ record: ["trace"] }, "record.0"],
    [
      { steps: [{ do: "看頁面", expect: [{ "web.url": {} }] }] },
      "steps.0.expect.0.web.url.matches",
    ],
    [{ budget: { actions: -1 } }, "budget.actions"],
    [{ actors: { visitor: { views: ["missing"] } } }, "actors.visitor.views.0"],
    [{ steps: [{ actor: "missing", do: "看頁面" }] }, "steps.0.actor"],
    [
      { steps: [{ wait_for: { "web.url": { view: "missing", matches: "/" } } }] },
      "steps.0.wait_for.web.url.view",
    ],
    [{ run: () => {} }, "steps"],
  ])("rejects invalid input at its field path: %j", (override, path) => {
    const result = flowSchema.safeParse({ ...flow, ...override });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.some((issue) => issue.path.join(".") === path)).toBe(true);
  });

  it.each([
    "{{vars.x",
    "{{run.id}}",
    "{{vars.x + 1}}",
    "{{{{vars.x}}}}",
    "{{{run.marker}}}",
    "{{secrets.}}",
  ])("rejects malformed variable %s", (story) => {
    expect(flowSchema.safeParse({ ...flow, story }).success).toBe(false);
  });

  it("keeps valid unresolved variables, including hook parameters and save values", () => {
    const story = "{{run.marker}} {{lease.telegram.group}} {{vars.bind_code}} {{secrets.password}}";
    expect(
      flowSchema.parse({
        ...flow,
        story,
        setup: [{ hook: "workspace.ready", params: { nested: [story] } }],
      }).story
    ).toBe(story);
  });

  it("validates configuration layers before merging, even if overridden", () => {
    expect(() => parseFlow(flow, { defaults: { tier: "typo" } }, { tier: "T1" })).toThrow();
    expect(qaConfigSchema.safeParse({ defaults: { budget: { actions: 0 } } }).success).toBe(false);
    expect(suiteSchema.safeParse({ record: ["rrweb"] }).success).toBe(true);
  });

  it("inherits heal policy and validates the separate healing runtime settings", () => {
    expect(parseFlow(flow, { defaults: { heal: "off" } }, { heal: "review" }).heal).toBe("review");
    expect(
      parseFlow({ ...flow, heal: "auto" }, { defaults: { heal: "off" } }, { heal: "review" }).heal
    ).toBe("auto");
    expect(
      qaConfigSchema.parse({
        heal: { runtime: "codex", model: "fake-cheap-model" },
      }).heal?.runtime
    ).toBe("codex");
    expect(qaConfigSchema.safeParse({ heal: { runtime: "pi" } }).success).toBe(false);
    expect(qaConfigSchema.parse({ heal: { runtime: "pi", model: "fake-cheap" } }).heal).toEqual({
      runtime: "pi",
      model: "fake-cheap",
    });
    expect(qaConfigSchema.safeParse({ heal: { discordChannelId: "123456789" } }).success).toBe(
      false
    );
    expect(flowSchema.safeParse({ ...flow, heal: "typo" }).success).toBe(false);
  });

  it("rejects auto healing for T1 across inherited configuration layers", () => {
    expect(() => parseFlow({ ...flow, tier: "T1", heal: "auto" })).toThrow(/T1/);
    expect(() => parseFlow({ ...flow, tier: "T1" }, { defaults: { heal: "auto" } })).toThrow(/T1/);
    expect(() => parseFlow(flow, { defaults: { tier: "T1" } }, { heal: "auto" })).toThrow(/T1/);
    expect(suiteSchema.safeParse({ tier: "T1", heal: "auto" }).success).toBe(false);
    expect(qaConfigSchema.safeParse({ defaults: { tier: "T1", heal: "auto" } }).success).toBe(
      false
    );
    for (const heal of ["review", "off"])
      expect(parseFlow({ ...flow, tier: "T1", heal }).heal).toBe(heal);
  });
});

describe("review regressions", () => {
  it.each(["}}", "{{", "{{ }}", 'JSON: {"a":{"b":1}} {{vars.name}}'])(
    "preserves literal braces in %s",
    (story) => {
      expect(flowSchema.parse({ ...flow, story }).story).toBe(story);
    }
  );

  it("accepts JSON SQL without interpreting closing braces as variables", () => {
    const sql = `SELECT 1 WHERE j = '{"a":{"b":1}}'`;
    expect(
      flowSchema.parse({ ...flow, steps: [{ expect: [{ "db.count": { sql, equals: 1 } }] }] })
        .steps[0].expect
    ).toEqual([{ "db.count": { sql, equals: 1 } }]);
  });

  it.each([
    ["missing after", [{ do: "看頁面", after: "nope" }], "steps.0.after"],
    ["missing after array", [{ do: "看頁面", after: ["nope"] }], "steps.0.after.0"],
    [
      "duplicate id",
      [
        { id: "same", do: "看頁面" },
        { id: "same", do: "看頁面" },
      ],
      "steps.1.id",
    ],
    ["unknown do actor", [{ do: { nobody: "看頁面" } }], "steps.0.do.nobody"],
  ])("checks step references: %s", (_name, steps, path) => {
    const result = flowSchema.safeParse({ ...flow, steps });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.map((issue) => issue.path.join("."))).toContain(path);
  });

  it("accepts after references to existing steps, including forward references", () => {
    expect(
      flowSchema.safeParse({
        ...flow,
        steps: [
          { id: "second", after: ["first"], do: { visitor: "看頁面" } },
          { id: "first", do: "開首頁" },
        ],
      }).success
    ).toBe(true);
  });
});
