import { describe, expect, it } from "vitest";
import { compile, CompileError } from "./compile";
import { flowAcceptance, parseFlow, type FlowInput, type FlowSpec } from "./flow";
import { conditionSchema, type AcceptanceSnapshot } from "./protocol";

const input: FlowInput = {
  key: "demo",
  name: "Demo",
  story: "A visitor reads a page",
  actors: { visitor: { views: ["web"] } },
  views: { web: { surface: "web", start: "/" } },
  steps: [{ do: "Read the page" }],
};
const flow = (override: Partial<FlowInput> = {}) => parseFlow({ ...input, ...override });
const hash = (override: Partial<FlowInput> = {}) =>
  compile(flow(override)).lanes[0].steps[0].stepHash;

describe("compile", () => {
  it("binds typed Web evidence to an actor's view and preserves the device declaration", () => {
    const device = { browser: "chromium", preset: "mobile", locale: "zh-TW" } as const;
    const plan = compile(
      flow({
        views: { web: { surface: "web", start: "/", device } },
        steps: [
          {
            do: "Submit the form",
            expect: [
              { "web.trace": { operation: "web_click" } },
              { "web.network": { method: "POST", path: "/submit", status: 200 } },
              { "web.visual": { baseline: "confirmation" } },
              { "web.a11y": {} },
            ],
          },
        ],
      })
    );
    expect(plan.views.web).toMatchObject({ device });
    expect(plan.lanes[0].steps[0].expect).toMatchObject([
      { type: "web.trace", view: "web", outcome: "passed", scope: "step" },
      { type: "web.network", view: "web", method: "POST", scope: "step" },
      { type: "web.visual", view: "web", baseline: "confirmation", maxDiffRatio: 0 },
      { type: "web.a11y", view: "web", exemptions: [] },
    ]);
  });

  it.each([
    { "web.trace": { operation: "web_click", within: "999999h" } },
    { "web.network": { method: "post", path: "/submit", status: 200 } },
    { "web.visual": { baseline: "confirmation", update: true } },
    { "web.a11y": { exemptions: [{ rule: "button-name", target: "#icon", reason: " " }] } },
  ])("rejects invalid Web conditions before compiling: %j", (condition) => {
    expect(() => flow({ steps: [{ do: "Submit", expect: [condition] }] })).toThrow();
  });

  it.each([false, true])("preserves literal prose, including actor map: %s", (actorMap) => {
    const text = '  輸入「你好，世界」\n  {"a": 1}  ';
    const step = compile(
      flow({ steps: [{ do: actorMap ? { visitor: text } : text, judge: text }] })
    ).lanes[0].steps[0];
    expect(step.do).toBe(text);
    expect(step.judge).toBe(text);
  });

  it("detaches every plan object from input and other plan locations", () => {
    const condition = { "db.row": { sql: "SELECT * FROM users", equals: { nested: [true] } } };
    const spec = flow({
      actors: { visitor: { views: ["web"] }, ops: { kind: "system", views: ["web"] } },
      expect_always: [condition],
      setup: [{ hook: "ready", params: { nested: [true] } }],
      teardown: [{ hook: "reset", params: { nested: [true] } }],
      steps: [
        {
          do: "Read",
          expect: [condition],
          wait_for: condition,
          save: { title: "{{vars.title}}" },
        },
      ],
    });
    const before = structuredClone(spec);
    const plan = compile(spec);
    const seen = new Set<object>();
    function checkReferences(value: unknown) {
      if (value === null || typeof value !== "object") return;
      expect(seen.has(value)).toBe(false);
      seen.add(value);
      Object.values(value).forEach(checkReferences);
    }
    checkReferences(spec);
    checkReferences(plan);

    const conditionsBefore = structuredClone(plan.expectations[0].conditions);
    const step = plan.lanes[0].steps[0];
    (step.expect[0].equals as { nested: boolean[] }).nested.push(false);
    expect(plan.expectations[0].conditions).toEqual(conditionsBefore);
    expect(plan.expectAlways).toEqual(conditionsBefore);
    expect(step.waitFor).toEqual(conditionsBefore[0]);
    plan.lanes[0].spec.views!.push("extra");
    expect(plan.lanes.map((lane) => lane.views)).toEqual([["web"], ["web"]]);
    (plan.hooks.setup[0].params!.nested as boolean[]).push(false);
    expect(spec).toEqual(before);
  });

  it("is deterministic, detached from input, and applies defaults", () => {
    const spec = flow();
    const before = structuredClone(spec);
    const plan = compile(spec);
    expect(plan).toEqual(compile(spec));
    expect(spec).toEqual(before);
    expect(plan).toMatchObject({
      key: "demo",
      version: 1,
      prod: "never",
      barriers: [],
      hooks: { setup: [], teardown: [] },
      expectAlways: [],
      lanes: [
        {
          actor: "visitor",
          kind: "user",
          views: ["web"],
          steps: [
            {
              id: "step-1",
              actor: "visitor",
              after: [],
              do: "Read the page",
              level: "hybrid",
              expect: [],
              save: {},
            },
          ],
        },
      ],
    });
    plan.views.web.start = "/changed";
    plan.lanes[0].views.push("other");
    expect(spec).toEqual(before);
  });

  it("compiles every step form and preserves unresolved values", () => {
    const plan = compile(
      flow({
        actors: { visitor: { views: ["web"] }, ops: { kind: "system" } },
        setup: [{ hook: "workspace.ready", params: { marker: "{{run.marker}}" } }],
        teardown: [{ hook: "workspace.reset" }],
        expect_always: [{ "web.no_console_errors": {} }],
        steps: [
          {
            id: "read",
            actor: ["visitor"],
            do: { visitor: "Read the page" },
            level: "pixel",
            within: "2m",
            save: { title: "{{vars.title}}" },
            judge: "The title is clear",
          },
          { expect: [{ "web.url": { matches: "/", within: "3s" } }], after: ["read"] },
          { wait_for: { "web.visible": { text: "Ready" } } },
          { wait_for: "visitor.ready" },
        ],
      })
    );
    expect(plan.lanes.map((lane) => [lane.actor, lane.steps.map((step) => step.id)])).toEqual([
      ["visitor", ["read", "step-2", "step-3", "step-4"]],
      ["ops", []],
    ]);
    const steps = plan.lanes[0].steps;
    expect(steps[0]).toMatchObject({
      after: [],
      do: "Read the page",
      level: "pixel",
      within: "2m",
      save: { title: "{{vars.title}}" },
    });
    expect(steps[1]).toMatchObject({
      after: ["read"],
      expect: [{ type: "web.url", view: "web", matches: "/", within: "3s" }],
    });
    expect(steps[2].waitFor).toEqual({ type: "web.visible", view: "web", text: "Ready" });
    expect(steps[3].waitFor).toBe("visitor.ready");
    expect(plan.expectAlways).toEqual([{ type: "web.no_console_errors" }]);
    expect(plan.expectations).toContainEqual({
      step: "read",
      conditions: [],
      judge: "The title is clear",
    });
    expect(plan.hooks.setup[0].params).toEqual({ marker: "{{run.marker}}" });
  });

  it("keeps explicit defaults equivalent and avoids generated ID collisions", () => {
    expect(hash()).toBe(
      hash({ steps: [{ do: "Read the page", level: "hybrid", expect: [], save: {} }] })
    );
    const plan = compile(flow({ steps: [{ do: "Read" }, { id: "step-1", expect: [] }] }));
    const ids = plan.lanes[0].steps.map((step) => step.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[1]).toBe("step-1");
  });

  it("infers views from ownership when actor views are omitted", () => {
    expect(
      compile(
        flow({
          actors: { visitor: {}, ops: { kind: "system" } },
          views: { web: { surface: "web" }, app: { surface: "testapp", owner: "ops" } },
        })
      ).lanes.map((lane) => lane.views)
    ).toEqual([["web"], ["app"]]);
  });

  it.each([
    { "web.url": { view: "web", matches: "/", within: "1m" } },
    { "web.visible": { text: "Ready" } },
    { "web.visible": { role: "button", name: "Save" } },
    { "web.images_loaded": {} },
    { "web.no_console_errors": { ignore: ["known"] } },
    { "telegram.message": { from: "bot", contains: "{{run.marker}}", reply_to: "mine", count: 1 } },
    { "telegram.no_message": { for: "5s" } },
    { "discord.message": { channel: "qa", has_button: "Open" } },
    { "email.received": { to: "{{vars.email}}", subject: "Welcome" } },
    { "http.status": { url: "https://example.test", equals: 200 } },
    { "db.count": { sql: "SELECT count(*) FROM users", equals: 0 } },
    { "db.row": { sql: "SELECT * FROM users", equals: { id: 1, nested: [true, null] } } },
    { "logs.contains": { filter: "severity=ERROR" } },
  ])("translates each ExpectSpec into the shared Condition: %j", (spec) => {
    const plan = compile(flow({ steps: [{ expect: [spec] }] }));
    const condition = plan.lanes[0].steps[0].expect[0];
    const [type, params] = Object.entries(spec)[0];
    expect(condition).toMatchObject({ type, ...params });
    expect(conditionSchema.parse(condition)).toEqual(condition);
  });

  it("removes optional undefined parameters from JSON conditions", () => {
    const condition = compile(
      flow({ steps: [{ expect: [{ "web.url": { matches: "/", within: undefined } }] }] })
    ).lanes[0].steps[0].expect[0];
    expect(condition).toEqual({ type: "web.url", matches: "/", view: "web" });
    expect(conditionSchema.parse(condition)).toEqual(condition);
  });

  it.each([
    [{ actors: { ops: { kind: "system" } } }, "actors: at least one user actor is required"],
    [
      { actors: { a: {}, b: {} }, steps: [{ do: "Read" }] },
      "steps[0].actor: a step must name its actor when the flow has more than one user actor",
    ],
    [
      { steps: [{ wait_for: "The spinner disappears" }] },
      "steps[0].wait_for: wait_for must name a signal as <actor>.<signal> or be an expect",
    ],
    [{ steps: [{ wait_for: "nobody.ready" }] }, "steps[0].wait_for: unknown user actor nobody"],
    [
      { steps: [{ expect: [{ "web.url": { matches: "/" } }], save: { title: "Title" } }] },
      "steps[0].save: save requires do",
    ],
    [
      {
        actors: { a: {}, b: {} },
        steps: [
          { id: "a1", actor: "a", after: "b1", do: "Read" },
          { id: "b1", actor: "b", after: "a1", do: "Read" },
        ],
      },
      "steps[0].after: dependency cycle a1 -> b1 -> a1",
    ],
    [
      { actors: { visitor: { count: 2 }, "visitor-1": {} } },
      "actors.visitor.count: generated actor name collision",
    ],
    [
      { actors: { visitor: {}, ops: { kind: "system", count: 2 } } },
      "actors.ops.count: system actor count greater than 1 is not supported",
    ],
    [{ steps: [{ id: "a", after: "a", do: "Read" }] }, 'steps[0].after: step "a" waits for itself'],
    [
      {
        steps: [
          { id: "a", after: "b", do: "Read" },
          { id: "b", do: "Read" },
        ],
      },
      'steps[0].after: step "a" waits for later step "b"',
    ],
    [
      {
        steps: [
          { id: "a", after: "b", do: "Read" },
          { id: "b", after: "a", do: "Read" },
        ],
      },
      'steps[0].after: step "a" waits for later step "b"',
    ],
    [
      { steps: [{ run: "testapp.break({})" }] },
      "steps[0].run: step step-1 uses run; the conductor does not support run yet",
    ],
    [
      { prod: "safe", steps: [{ run: "testapp.break({})" }] },
      "steps[0].run: step step-1 uses run; the conductor does not support run yet",
    ],
    [
      {
        actors: { visitor: {}, ops: { kind: "system" } },
        steps: [{ id: "fire", actor: "ops", do: "Break the app" }],
      },
      "steps[0].actor: step fire runs on system actor ops; the conductor does not support steps on system actors yet",
    ],
    [
      {
        actors: { visitor: {}, ops: { kind: "system" } },
        steps: [{ id: "fire", do: { ops: "Break the app" } }],
      },
      "steps[0].do: step fire runs on system actor ops; the conductor does not support steps on system actors yet",
    ],
    [
      {
        actors: { visitor: {}, ops: { kind: "system" } },
        steps: [{ id: "fire", actor: "ops", expect: [{ "web.url": { matches: "/" } }] }],
      },
      "steps[0].actor: step fire runs on system actor ops",
    ],
    [
      { prod: "safe", setup: [{ hook: "workspace.ready" }] },
      "setup[0].hook: prod: safe cannot execute hook",
    ],
    [
      { prod: "safe", teardown: [{ hook: "workspace.reset" }] },
      "teardown[0].hook: prod: safe cannot execute hook",
    ],
  ] satisfies [Partial<FlowInput>, string][])(
    "rejects unsupported or unsafe flows: %j",
    (override, message) => {
      expect(() => compile(flow(override))).toThrow(message);
    }
  );

  it.each([
    [{ steps: [{ actor: ["visitor", "ops"], do: "Read" }] }, "steps[0].actor"],
    [{ steps: [{ do: { visitor: "Read", ops: "Run" } }] }, "steps[0].do"],
    [{ steps: [{ do: {} }] }, "steps[0].do"],
    [{ steps: [{ actor: "ops", do: { visitor: "Read" } }] }, "steps[0].do"],
  ] satisfies [Partial<FlowInput>, string][])(
    "rejects ambiguous step actor selection: %j",
    (override, path) => {
      expect(() =>
        compile(flow({ actors: { visitor: {}, ops: { kind: "system" } }, ...override }))
      ).toThrow(`${path}: a step must select exactly one actor`);
    }
  );

  it.each([
    [{ steps: [{ actor: "missing", do: "Read" }] }, "steps[0].actor: unknown actor missing"],
    [
      { actors: { visitor: { views: ["missing"] } } },
      "actors.visitor.views[0]: unknown view missing",
    ],
    [{ steps: [{ after: "missing", do: "Read" }] }, "steps[0].after: unknown step id missing"],
    [
      { steps: [{ expect: [{ "web.url": { view: "missing", matches: "/" } }] }] },
      "unknown view missing",
    ],
  ])("checks references at the compiler boundary: %j", (override, message) => {
    expect(() => compile({ ...flow(), ...override } as FlowSpec)).toThrow(message);
  });

  it("orders each lane by itself and adds explicit edges across lanes", () => {
    const plan = compile(
      flow({
        actors: { alice: { views: ["web"] }, bob: { views: ["web"] } },
        steps: [
          { id: "code", actor: "alice", do: "Create a code", save: { code: "The code" } },
          { id: "look", actor: "bob", do: "Look around" },
          { id: "use", actor: "bob", after: "bind", do: "Use {{vars.alice.code}}" },
          { id: "bind", actor: "alice", do: "Bind" },
          { id: "wait", do: { bob: "Continue" }, wait_for: "alice.bound" },
        ],
      })
    );
    expect(
      plan.lanes.map((lane) => [lane.actor, lane.steps.map(({ id, after }) => [id, after])])
    ).toEqual([
      [
        "alice",
        [
          ["code", []],
          ["bind", ["code"]],
        ],
      ],
      [
        "bob",
        [
          ["look", []],
          ["use", ["look", "bind"]],
          ["wait", ["use"]],
        ],
      ],
    ]);
    expect(plan.lanes[1].steps[2].waitFor).toBe("alice.bound");
  });

  it("reports structured issues and caller-supplied source positions", () => {
    const spec = flow({ steps: [{ run: "testapp.break({})" }] });
    try {
      compile(spec, {
        file: "demo.flow.yaml",
        position: (path) => {
          expect(path).toEqual(["steps", 0, "run"]);
          return { line: 12, col: 10 };
        },
      });
      expect.fail("expected compilation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(CompileError);
      expect((error as CompileError).issues[0].path).toEqual(["steps", 0, "run"]);
      expect((error as Error).message).toBe(
        "demo.flow.yaml:12:10 steps[0].run: step step-1 uses run; the conductor does not support run yet"
      );
    }
  });

  it("points cycle errors at the explicit after edge, including array entries", () => {
    const spec = flow({
      steps: [
        { id: "start", do: "Start" },
        { id: "a", after: ["start", "b"], do: "Read" },
        { id: "b", do: "Finish" },
      ],
    });
    let error: unknown;
    try {
      compile(spec, {
        file: "cycle.flow.yaml",
        position: (path) => {
          expect(path).toEqual(["steps", 1, "after", 1]);
          return { line: 9, col: 7 };
        },
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CompileError);
    expect((error as CompileError).issues).toEqual([
      { path: ["steps", 1, "after", 1], message: 'step "a" waits for later step "b"' },
    ]);
    expect((error as Error).message).toBe(
      'cycle.flow.yaml:9:7 steps[1].after[1]: step "a" waits for later step "b"'
    );
  });
});

describe("stepHash", () => {
  it("hashes only the ID and text of the criteria this flow covers", () => {
    const suite: AcceptanceSnapshot = {
      source: "_suite.yaml",
      revision: "a".repeat(64),
      criteria: [
        { id: "read", text: "Read the page", source: "urn:example:read" },
        { id: "edit", text: "Edit the page" },
      ],
      flows: [{ flow: "demo", covers: ["read"] }],
    };
    const withSuite = (acceptance: AcceptanceSnapshot, covers?: string[]) =>
      compile({ ...flow(), covers, [flowAcceptance]: acceptance });
    const initial = withSuite(suite, ["read"]);
    const updated = withSuite(
      {
        source: "docs/_suite.yaml",
        revision: "b".repeat(64),
        criteria: [
          { id: "read", text: "Read the page", source: "urn:example:new" },
          { id: "edit", text: "Save the page" },
        ],
        flows: [...suite.flows, { flow: "editor", covers: ["edit"] }],
      },
      ["read"]
    );
    const edited = withSuite(
      { ...suite, criteria: [{ id: "read", text: "Read the updated page" }, suite.criteria[1]] },
      ["read"]
    );
    expect(updated.acceptance).not.toEqual(initial.acceptance);
    expect(updated.lanes[0].steps[0].stepHash).toBe(initial.lanes[0].steps[0].stepHash);
    expect(edited.lanes[0].steps[0].stepHash).not.toBe(initial.lanes[0].steps[0].stepHash);
    expect(withSuite(suite, ["edit"]).lanes[0].steps[0].stepHash).not.toBe(
      initial.lanes[0].steps[0].stepHash
    );
    expect(withSuite(suite).lanes[0].steps[0].stepHash).toBe(hash());
  });

  it.each(["do", "judge"] as const)("normalizes only %s in the hash", (field) => {
    expect(hash({ steps: [{ expect: [], [field]: '  輸入「你好，世界」\n  {"a": 1}  ' }] })).toBe(
      hash({ steps: [{ expect: [], [field]: '輸入"你好,世界" {"a": 1}' }] })
    );
    expect(hash({ steps: [{ expect: [], [field]: "Read" }] })).not.toBe(
      hash({ steps: [{ expect: [], [field]: "Write" }] })
    );
  });

  it("normalizes prose whitespace and full-width punctuation", () => {
    expect(hash({ steps: [{ do: "  Read  the\npage！  " }] })).toBe(
      hash({ steps: [{ do: "Read the page!" }] })
    );
    expect(hash({ steps: [{ do: "讀完頁面，然後離開。" }] })).toBe(
      hash({ steps: [{ do: "讀完頁面,然後離開." }] })
    );
    expect(hash()).toMatch(/^[a-f0-9]{64}$/);
    expect(hash()).not.toBe(hash({ steps: [{ do: "Edit the page" }] }));
  });

  it.each([
    { version: 2 },
    { actors: { visitor: { role: "admin", views: ["web"] } } },
    { actors: { visitor: { persona: "curious", views: ["web"] } } },
    { steps: [{ do: "Read the page", judge: "Check layout" }] },
    { steps: [{ do: "Read the page", level: "pixel" as const }] },
    { steps: [{ do: "Read the page", within: "2m" }] },
    { steps: [{ do: "Read the page", save: { title: "Read title" } }] },
    { expect_always: [{ "web.no_console_errors": {} }] },
    { views: { web: { surface: "web", start: "/other" } } },
  ] satisfies Partial<FlowInput>[])(
    "invalidates when execution meaning changes: %j",
    (override) => {
      expect(hash()).not.toBe(hash(override));
    }
  );

  it("preserves exact matcher strings; sorts object keys; ignores unused views", () => {
    expect(hash({ steps: [{ expect: [{ "web.visible": { text: "a  b" } }] }] })).not.toBe(
      hash({ steps: [{ expect: [{ "web.visible": { text: "a b" } }] }] })
    );
    expect(
      hash({ views: { web: { start: "/", surface: "web" }, unused: { surface: "email" } } })
    ).toBe(hash());
    expect(hash({ steps: [{ expect: [{ "web.url": { matches: "/", view: "web" } }] }] })).toBe(
      hash({ steps: [{ expect: [{ "web.url": { view: "web", matches: "/" } }] }] })
    );
  });
});
