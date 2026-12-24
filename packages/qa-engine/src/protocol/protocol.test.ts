import { describe, expect, it } from "vitest";
import {
  controlSchemas,
  flushArtifactsRequestSchema,
  flushArtifactsResponseSchema,
  judgeResultSchema,
  modelAccessSchema,
  replayManifestSchema,
  runEventSchema,
  toolResultSchema,
} from "./index";

const base = {
  seq: 42,
  t: 183402,
  actor: "alice",
  view: "alice.tg",
  by: "agent",
  step: "notified",
};
const example = {
  ...base,
  kind: "action",
  tool: "telegram_press",
  args: { label: "查看調查" },
  ok: true,
  ms: 812,
  changed: true,
  shot: "shots/42.webp",
};

describe("run event protocol", () => {
  it("records a wait for resources by name and count only", () => {
    const event = {
      seq: 3,
      t: 10,
      by: "conductor",
      kind: "lease_requested",
      resources: [
        { actor: "buyer", kind: "app-user", count: 2, step: "sign_in" },
        { actor: "$flow", kind: "named", count: 1, resource: "inbox" },
      ],
    };
    expect(runEventSchema.parse(event)).toEqual(event);
    const leaked = [{ ...event.resources[0], value: { password: "p" } }];
    expect(runEventSchema.safeParse({ ...event, resources: leaked }).success).toBe(false);
    const ended = { seq: 4, t: 20, by: "conductor", kind: "lease_failed", reason: "timeout" };
    expect(runEventSchema.parse(ended)).toEqual(ended);
    // Logs written before these events go straight from the phase to the lease.
    const old = {
      seq: 3,
      t: 10,
      by: "conductor",
      kind: "lease_acquired",
      leaseId: "l1",
      resources: [],
    };
    expect(runEventSchema.parse(old)).toEqual(old);
  });
  it("preserves semantic descriptions and viewport points alongside legacy refs", () => {
    const target = {
      layer: "semantic",
      ref: "e3",
      role: "textbox",
      name: "Name",
      label: "Name",
      point: { x: 30, y: 20 },
      viewport: { width: 1568, height: 980 },
    };
    for (const item of [
      target,
      { layer: "semantic", ref: "e1" },
      { layer: "semantic", role: "document", name: "https://example.com" },
    ]) {
      const event = { ...example, target: item };
      expect(controlSchemas.events.response.parse([event])).toEqual([event]);
    }
    expect(
      runEventSchema.safeParse({ ...example, target: { ...target, point: { x: -1, y: 0 } } })
        .success
    ).toBe(false);
  });
  it.each([
    "log",
    "debug",
    "info",
    "error",
    "warning",
    "dir",
    "dirxml",
    "table",
    "trace",
    "clear",
    "startGroup",
    "startGroupCollapsed",
    "endGroup",
    "assert",
    "profile",
    "profileEnd",
    "count",
    "time",
    "timeEnd",
  ])("preserves the Playwright console type %s", (level) => {
    const event = { ...base, kind: "console", level, text: "" };
    expect(controlSchemas.events.response.parse([event])).toEqual([event]);
  });

  it("rejects unknown console types", () => {
    expect(
      runEventSchema.safeParse({ ...base, kind: "console", level: "unknown", text: "" }).success
    ).toBe(false);
  });

  it("preserves empty page errors and judge reasons in event batches", () => {
    const result = { verdict: "failed", reason: "", evidence: {} };
    const events = [
      { ...base, kind: "page_error", message: "" },
      {
        ...base,
        seq: 43,
        kind: "judge_result",
        condition: "ready",
        result,
      },
    ];
    expect(controlSchemas.events.response.parse(events)).toEqual(events);
    expect(judgeResultSchema.parse(result).reason).toBe("");
  });
  it.each([1, 2])("reads a v%s replay manifest without isolation metadata", (schemaVersion) => {
    const manifest = {
      schemaVersion,
      format: "rrweb",
      recorder: { name: "@rrweb/record", version: "2" },
      player: { name: "@rrweb/replay", version: "2" },
      assets: "assets.json",
      views: [
        {
          view: "alice",
          index: "index.json",
          browser: "Chromium",
          viewport: { width: 800, height: 600 },
          segments: [],
        },
      ],
      warnings: [],
    };
    expect(replayManifestSchema.parse(manifest)).toEqual(manifest);
  });
  it("round trips the issue example as one NDJSON line", () => {
    expect(runEventSchema.parse(JSON.parse(JSON.stringify(example)))).toEqual(example);
  });
  it("preserves both action screenshots and accepts older events without beforeShot", () => {
    const event = { ...example, beforeShot: "shots/before.webp" };
    expect(controlSchemas.events.response.parse([event, example])).toEqual([event, example]);
    expect(runEventSchema.safeParse({ ...event, beforeShot: "" }).success).toBe(false);
  });

  it.each([
    { kind: "run_phase", phase: "running" },
    {
      kind: "view_opened",
      actor: "alice",
      view: "alice.web",
      type: "page",
      url: "https://example.com",
    },
    { kind: "view_closed", view: "alice.web" },
    { kind: "step_started", actor: "alice", step: "login" },
    {
      kind: "expect_result",
      condition: { type: "web.visible", text: "Settings" },
      result: { passed: false, evidence: { missing: "Settings" } },
    },
    {
      kind: "judge_result",
      condition: "The chart is readable",
      result: { verdict: "inconclusive", reason: "No chart", evidence: {} },
    },
    { kind: "agent_text", text: "Ready" },
    { kind: "usage", inputTokens: 100, outputTokens: 20 },
    { kind: "step_finished", step: "login", status: "passed" },
    { kind: "run_finished", verdict: "passed" },
    {
      kind: "deadlock",
      lanes: [
        { actor: "alice", step: "bind", waitsFor: ["signal bob.ready"] },
        { actor: "bob", waitsFor: [] },
      ],
    },
    {
      kind: "record_started",
      view: "alice.web",
      format: "rrweb",
      index: "views/alice.web/index.json",
    },
    {
      kind: "record_stopped",
      view: "alice.web",
      format: "rrweb",
      index: "views/alice.web/index.json",
    },
  ])("validates $kind", (event) => {
    expect(runEventSchema.safeParse({ seq: 1, t: 0, by: "system", ...event }).success).toBe(true);
  });

  it("preserves pixel cursor paths and image-to-viewport geometry", () => {
    const target = {
      layer: "pixel",
      x: 30,
      y: 20,
      viewport: { width: 1568, height: 980 },
      image: { width: 784, height: 490 },
      path: [
        { x: 10, y: 10, t: 183400 },
        { x: 30, y: 20, t: 183402 },
      ],
    };
    expect(runEventSchema.parse({ ...example, target })).toEqual({ ...example, target });
    expect(runEventSchema.safeParse({ ...example, target: { layer: "pixel" } }).success).toBe(
      false
    );
    expect(
      runEventSchema.safeParse({ ...example, target: { layer: "semantic", ref: "e12" } }).success
    ).toBe(true);
  });

  it.each([
    { seq: -1 },
    { seq: 1.5 },
    { t: -1 },
    { by: "user" },
    { kind: "unknown" },
    { ms: -1 },
    { args: { value: undefined } },
    { video: "run.mp4" },
    { trace: "run.zip" },
  ])("rejects malformed events %j", (patch) => {
    expect(runEventSchema.safeParse({ ...example, ...patch }).success).toBe(false);
  });
});

it("validates tool success and failure without accepting missing error details", () => {
  const emptyMessage = { ok: false, error: { code: "failed", message: "" }, ms: 1 };
  expect(toolResultSchema.parse(emptyMessage)).toEqual(emptyMessage);
  expect(
    toolResultSchema.safeParse({ ...emptyMessage, error: { code: "", message: "" } }).success
  ).toBe(false);
  expect(
    toolResultSchema.parse({ ok: true, data: { snapshot: "button [ref=e1]" }, ms: 1 })
  ).toEqual({ ok: true, data: { snapshot: "button [ref=e1]" }, ms: 1 });
  expect(
    toolResultSchema.safeParse({
      ok: false,
      error: { code: "not_found", message: "No button" },
      ms: 1,
    }).success
  ).toBe(true);
  expect(toolResultSchema.safeParse({ ok: false, ms: 1 }).success).toBe(false);
});

it("preserves an optional redacted condition in expect responses", () => {
  const response = { passed: false, evidence: {}, condition: { type: "web.url", matches: "***" } };
  expect(controlSchemas.expect.response.parse(response)).toEqual(response);
  expect(
    controlSchemas.expect.response.safeParse({ ...response, condition: { type: "" } }).success
  ).toBe(false);
});

it("defaults model access to the CLI login and keeps env explicit", () => {
  expect(modelAccessSchema.parse(undefined)).toEqual({ mode: "inherit-login" });
  expect(modelAccessSchema.parse({ mode: "env", env: { MODEL_TOKEN: "test-only" } }).mode).toBe(
    "env"
  );
  expect(modelAccessSchema.safeParse({ mode: "env" }).success).toBe(false);
});

it("validates every control request and response pair", () => {
  const examples = {
    openView: [
      { actor: "alice", view: "alice.web", type: "page", url: "https://example.com" },
      { actor: "alice", view: "alice.web", type: "page", url: "https://example.com" },
    ],
    renderView: [
      { view: "alice.chat", content: { template: "chat", title: "Alerts", messages: [] } },
      { view: "alice.chat", rendered: true },
    ],
    closeView: [{ view: "alice.web" }, { view: "alice.web", closed: true }],
    setStep: [
      { actor: "alice", step: "read", level: "hybrid" },
      { actor: "alice", step: "read", level: "hybrid" },
    ],
    expect: [
      { actor: "alice", view: "alice.web", condition: { type: "web.url", matches: "/inbox" } },
      { passed: true, evidence: {} },
    ],
    recordStart: [
      { views: ["alice.web"] },
      { format: "rrweb", recordings: [{ view: "alice.web", index: "views/alice.web/index.json" }] },
    ],
    recordStop: [
      { views: ["alice.web"] },
      { format: "rrweb", recordings: [{ view: "alice.web", index: "views/alice.web/index.json" }] },
    ],
    flushArtifacts: [
      { destination: { type: "directory", path: ".qa/runs/r1" } },
      { artifacts: [{ path: "events.ndjson", contentType: "application/x-ndjson", bytes: 10 }] },
    ],
    health: [{}, { status: "ready", t: 0 }],
    events: [{ afterSeq: 41 }, [example]],
  };
  for (const [method, [request, response]] of Object.entries(examples)) {
    const schemas = controlSchemas[method as keyof typeof controlSchemas];
    expect(schemas.request.safeParse(request).success, method).toBe(true);
    expect(schemas.response.safeParse(response).success, method).toBe(true);
  }
  expect(controlSchemas.events.request.parse({})).toEqual({ afterSeq: 0 });
  expect(controlSchemas.events.request.safeParse({ afterSeq: -1 }).success).toBe(false);
  expect(
    controlSchemas.recordStart.response.safeParse({ format: "mp4", recordings: [] }).success
  ).toBe(false);
});

it("preserves rrweb browser time independently from stage receipt time", async () => {
  const { replayEventSchema } = await import("./index");
  const replay = {
    seq: 1,
    t: 500,
    view: "alice.web",
    event: { type: 2, timestamp: 1792834000000, data: { node: { type: 0, id: 1 } } },
  };
  expect(replayEventSchema.parse(replay)).toEqual(replay);
  expect(replayEventSchema.safeParse({ ...replay, event: { type: 2, data: {} } }).success).toBe(
    false
  );
});

it("preserves frozen snapshot handles through signed flush request and response", () => {
  const destination = {
    type: "signed-urls",
    snapshot: "stage-frozen-snapshot",
    urls: { "manifest.json": "https://storage.googleapis.com/fake/object" },
  };
  expect(flushArtifactsRequestSchema.parse({ destination })).toEqual({ destination });
  const response = { snapshot: destination.snapshot, artifacts: [] };
  expect(flushArtifactsResponseSchema.parse(response)).toEqual(response);
  expect(
    flushArtifactsRequestSchema.parse({ destination: { type: "directory", path: "/local/export" } })
  ).toEqual({ destination: { type: "directory", path: "/local/export" } });
});
