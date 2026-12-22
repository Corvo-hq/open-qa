import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ReplayEvent } from "@corvo/qa-engine/protocol";
import { actionCaption, runTime, type ReplayView } from "@corvo/qa-replay";
import { RunAdapter } from "./run-adapter";
import { MAX_KEY_EVENTS } from "./recording-scan";
import { runFixture } from "../scripts/run-fixture.mjs";
import { settleClock } from "../scripts/clock-cases.mjs";
import { multiViewFixture } from "../scripts/multi-view-fixture.mjs";
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.map((r) => rm(r, { recursive: true, force: true })));
});
it("shows the recorded suite criteria and uses only attempts from the same batch", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const taxonomy = { project: "fixture", version: "checkout-v1" };
  const category = "inventory-rule";
  const registryPath = join(root, "registry.json");
  await writeFile(
    registryPath,
    JSON.stringify({
      projects: {
        [taxonomy.project]: {
          activeVersion: taxonomy.version,
          versions: [
            {
              version: taxonomy.version,
              categories: [{ id: category, description: "Inventory check failed" }],
            },
          ],
        },
      },
    })
  );
  vi.stubEnv("OPEN_QA_CLASSIFICATION_REGISTRY", registryPath);
  const digest = "a".repeat(64);
  const flows = [
    { flow: "checkout", covers: ["reserve"] },
    { flow: "verify", covers: ["confirm"] },
    { flow: "receipt", covers: ["receipt"] },
    { flow: "refund", covers: ["cancel"] },
  ];
  const acceptance = {
    source: "checkout/_suite.yaml",
    revision: digest,
    criteria: ["reserve", "confirm", "receipt", "cancel", "manual"].map((id) => ({
      id,
      text: `Recorded criterion for ${id}`,
      ...(id === "manual" && { source: "urn:example:manual" }),
    })),
    flows,
  };
  for (const [id, flow, verdict, outcome, batchId] of [
    ["r1", "checkout", "passed", undefined, "test-batch"],
    ["r2", "verify", "failed", undefined, "test-batch"],
    ["r3", "receipt", "error", "blocked", "test-batch"],
    ["r4", "refund", "passed", undefined, "another-batch"],
  ]) {
    const { directory } = await runFixture(root, id!);
    const file = join(directory, "run.json");
    const stored = JSON.parse(await readFile(file, "utf8"));
    Object.assign(stored.run, {
      flow,
      metadata: {
        ...stored.run.metadata,
        resultTrace: {
          schemaVersion: 1,
          projectId: "fixture",
          caseId: `case:fixture:${flow}`,
          executionId: `execution:${id}`,
          attemptId: id,
          attempt: 1,
          started: true,
          retryOf: null,
          batchId,
          caseRevision: digest,
          trial: null,
          target: null,
          targetRevision: null,
          commit: null,
          parameters: {
            runtime: null,
            modelAccess: null,
            placement: null,
            agentAt: null,
            headed: null,
            level: null,
            device: null,
            persona: null,
            replay: null,
          },
          parameterFingerprint: digest,
          environmentFingerprint: digest,
          acceptance,
          covers: flows.find((entry) => entry.flow === flow)!.covers,
          outcome,
          traceability: { owner: "QA" },
        },
      },
    });
    stored.result = {
      verdict,
      finishedAt: stored.run.startedAt + 1000,
      reason: "password=PRIVATE",
    };
    if (id === "r2")
      stored.classification = {
        category,
        taxonomy,
        source: "rule",
        confidence: 1,
        reason: "Inventory check failed",
      };
    await writeFile(file, JSON.stringify(stored));
  }
  const result = await new RunAdapter(root, "fixture").detail(
    { principal: "local-owner", projectId: "fixture" },
    "r2"
  );
  expect(result.kind).toBe("success");
  if (result.kind !== "success") throw new Error("Run detail unavailable");
  expect(result.data.classification).toMatchObject({ category, taxonomy, status: "active" });
  expect(result.data.acceptance?.[0].criteria).toMatchObject([
    { id: "reserve", status: "passed" },
    { id: "confirm", status: "failed", attempts: [{ owner: "QA", status: "failed" }] },
    { id: "receipt", status: "blocked" },
    { id: "cancel", status: "unexecuted", unexecutedFlows: ["refund"] },
    {
      id: "manual",
      status: "uncovered",
      text: "Recorded criterion for manual",
      source: "urn:example:manual",
    },
  ]);
  expect(JSON.stringify(result.data.acceptance)).not.toContain("PRIVATE");
});
it("validates selected artifacts and preserves results when replay is corrupt", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\ntimeZone: Asia/Taipei\n");
  await writeFile(
    join(root, "reservation.flow.yaml"),
    "key: Checkout confirmation\nname: Confirm reservation\nstory: Check that a seat is reserved\nactors: { visitor: {views: [web], lease: guest} }\nviews: {web: {surface: web}}\nsteps: [{id: checkout, do: Reserve a seat}]\n"
  );
  const { stage, digest, directory } = await runFixture(root, "r1");
  const record = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
  const taxonomy = { project: "fixture", version: "archived-v1" };
  record.classification = {
    category: "unregistered-legacy",
    taxonomy,
    source: "rule",
    confidence: 1,
    reason: "Historical failure",
  };
  await writeFile(join(directory, "run.json"), JSON.stringify(record));
  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  const query = new URLSearchParams({ view: "web", id: "0" });
  const detail = await adapter.detail(context, "r1");
  expect(detail.kind === "success" && detail.data.classification).toMatchObject({
    category: "unregistered-legacy",
    status: "unknown",
    taxonomy,
  });
  expect(detail.kind === "success" && detail.data.testCase).toMatchObject({
    name: "Confirm reservation",
    revision: "Current project definition",
    actors: ["visitor"],
    prerequisites: ["visitor needs guest"],
  });
  expect(detail.kind === "success" && detail.data.steps[0]).toMatchObject({
    instruction: "Reserve a seat",
    checks: ["“Order confirmed” is visible"],
    actions: expect.arrayContaining([{ t: 3750, view: "web", label: "Click “Reserve”" }]),
  });
  expect(JSON.stringify(detail)).not.toContain("ACTION_SENTINEL");
  expect(detail.kind === "success" && detail.data.steps[0].failureView).toBe("web");
  expect(detail.kind === "success" && detail.data.steps[1].failureView).toBeNull();
  expect(detail.kind === "success" && detail.data.initialTime).toBe(31125);
  expect(detail.kind === "success" && detail.data.timeZone).toBe("Asia/Taipei");
  await runFixture(root, "no-view", "");
  const noView = await adapter.detail(context, "no-view");
  expect(noView.kind === "success" && noView.data.steps[0].failureView).toBeNull();
  await runFixture(root, "different-view", "other");
  const otherView = await adapter.detail(context, "different-view");
  expect(otherView.kind === "success" && otherView.data.steps[0].failureView).toBe("other");
  expect(await adapter.replay(context, "r1", "index", query)).toMatchObject({
    offset: 0,
    warning: null,
  });
  const block = await adapter.replay(context, "r1", "block", query);
  expect(JSON.stringify(block)).toContain("open-qa-asset:");
  expect(JSON.stringify(block)).not.toContain("onerror");
  await expect(adapter.events({ ...context, projectId: "other" }, "r1", "1")).rejects.toThrow();
  await expect(adapter.events(context, "r1", "../1")).rejects.toThrow();
  expect(await adapter.events(context, "r1", "3")).toMatchObject({ nextEvent: null });
  await expect(
    adapter.replay(context, "r1", "block", new URLSearchParams({ view: "other", id: "0" }))
  ).rejects.toThrow();
  await expect(
    adapter.replay(context, "r1", "block", new URLSearchParams({ view: "web", id: "../private" }))
  ).rejects.toThrow();
  await rm(join(stage, "events.ndjson"));
  expect(await adapter.replay(context, "r1", "index", query)).toMatchObject({
    warning: "Clock anchor missing. Using stage time.",
  });
  await writeFile(join(stage, "assets", digest), "corrupt");
  await expect(adapter.replay(context, "r1", "block", query)).rejects.toThrow();
  await writeFile(join(stage, "views/web/000001.ndjson.gz"), "corrupt");
  await expect(adapter.replay(context, "r1", "block", query)).rejects.toThrow();
  expect((await adapter.detail(context, "r1")).kind).toBe("success");
});
it("uses explicit failure views and leaves ambiguous failures unrecorded", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const { directory } = await runFixture(root, "r1");
  const metadata = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
  const original = (await readFile(join(directory, "events.ndjson"), "utf8"))
    .slice(0, metadata.eventIndex.bytes)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const adapter = new RunAdapter(root, "fixture");
  for (const explicit of [false, true]) {
    const rows = original
      .flatMap((e) =>
        e.kind === "expect_result"
          ? [e, { ...e, condition: { ...e.condition, view: "other" } }]
          : [{ ...e, ...(explicit && e.kind === "step_finished" ? { view: "failure-page" } : {}) }]
      )
      .map((e, i) => ({ ...e, seq: i + 1 }));
    const log = rows.map((e) => JSON.stringify(e)).join("\n") + "\n";
    metadata.eventIndex = {
      ...metadata.eventIndex,
      bytes: Buffer.byteLength(log),
      count: rows.length,
      lastSeq: rows.length,
    };
    await writeFile(join(directory, "run.json"), JSON.stringify(metadata));
    await writeFile(join(directory, "events.ndjson"), log);
    const result = await adapter.detail({ principal: "local-owner", projectId: "fixture" }, "r1");
    expect(result.kind === "success" && result.data.steps[0].failureView).toBe(
      explicit ? "failure-page" : null
    );
  }
});
it("bounds the initial event projection and pages committed summaries without raw payloads", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  await runFixture(root, "r1");
  const dir = join(root, "runs/r1");
  const rows = Array.from({ length: 405 }, (_, i) => ({
    kind: "agent_text",
    seq: i + 1,
    t: i,
    by: "agent",
    actor: "reader",
    text: "password=PRIVATE https://user:pass@example.com/path?token=PRIVATE#PRIVATE",
  }));
  const log = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const metadata = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
  metadata.eventIndex = { bytes: Buffer.byteLength(log), count: 405, lastSeq: 405, lastT: 404 };
  await writeFile(join(dir, "run.json"), JSON.stringify(metadata));
  await writeFile(join(dir, "events.ndjson"), log + "UNCOMMITTED_PRIVATE");
  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  const detail = await adapter.detail(context, "r1");
  expect(detail.kind).toBe("success");
  if (detail.kind === "success") {
    expect(detail.data.events).toHaveLength(200);
    expect(detail.data.nextEvent).toBe(200);
  }
  const second = await adapter.events(context, "r1", "200");
  expect(second.events).toHaveLength(200);
  expect(second.nextEvent).toBe(400);
  const last = await adapter.events(context, "r1", "400");
  expect(last.events).toHaveLength(5);
  expect(last.nextEvent).toBeNull();
  expect(JSON.stringify({ detail, second, last })).not.toMatch(/PRIVATE|user:pass|token=/);
});
it("authorizes before reading, projects only committed data and rejects linked exports", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  await mkdir(join(root, "runs/r1"), { recursive: true });
  const event = {
    kind: "step_started",
    seq: 1,
    t: 1500,
    by: "conductor",
    actor: "reader",
    step: "open",
  };
  const log = JSON.stringify(event) + "\n";
  await writeFile(join(root, "runs/r1/events.ndjson"), log + "UNCOMMITTED_SECRET");
  await writeFile(
    join(root, "runs/r1/run.json"),
    JSON.stringify({
      run: {
        id: "r1",
        flow: "sign-in",
        startedAt: 1000,
        metadata: { executionSnapshot: { secret: "PRIVATE" } },
      },
      eventIndex: { bytes: Buffer.byteLength(log), count: 1, lastSeq: 1, lastT: 1500 },
    })
  );
  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  await expect(adapter.detail({ ...context, projectId: "other" }, "r1")).rejects.toThrow();
  const result = await adapter.detail(context, "r1");
  expect(result.kind).toBe("success");
  if (result.kind === "success") {
    expect(result.data.steps[0].seek).toBe(1500);
    expect(result.data.recording.state).toBe("missing");
  }
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|UNCOMMITTED/);
  await symlink(join(root, "config.yaml"), join(root, "runs/r1/report.html"));
  await expect(adapter.report(context, "r1")).rejects.toThrow();
  await expect(adapter.replay(context, "../r1", "index", new URLSearchParams())).rejects.toThrow();
});

it("reads each scoped view independently with calibrated timeline and corrupt-neighbor isolation", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const { stage } = await multiViewFixture(root);
  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  const detail = await adapter.detail(context, "multi");
  expect(detail.kind).toBe("success");
  if (detail.kind !== "success") return;
  expect(detail.data.recordings.map((v) => [v.view, v.actor])).toEqual([
    ["alice.web", "alice"],
    ["alice.email", "alice"],
    ["bob.web", "bob"],
    ["observer", null],
  ]);
  expect(detail.data.steps.find((s) => s.id === "confirm-delivery")?.failureView).toBe("bob.web");
  for (const [view, offset] of [
    ["alice.web", 0],
    ["alice.email", 170],
    ["bob.web", 310],
    ["observer", 500],
  ] as const) {
    const query = new URLSearchParams({ view, id: "6" });
    expect(await adapter.replay(context, "multi", "index", query)).toMatchObject({ offset });
    await expect(
      adapter.replay({ ...context, projectId: "foreign" }, "multi", "block", query)
    ).rejects.toThrow();
    await expect(adapter.replay(context, "multi", "block", query)).resolves.toHaveProperty("rows");
  }
  await writeFile(join(stage, "views/alice.email/000007.ndjson.gz"), "corrupt");
  await expect(
    adapter.replay(context, "multi", "block", new URLSearchParams({ view: "alice.email", id: "6" }))
  ).rejects.toThrow();
  await expect(
    adapter.replay(context, "multi", "block", new URLSearchParams({ view: "bob.web", id: "6" }))
  ).resolves.toHaveProperty("rows");
  const result = await adapter.detail(context, "multi");
  expect(result.kind === "success" && result.data.status.status).toBe("failed");
});

it("projects heal evidence and authorizes only referenced, bounded PNG screenshots", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const { directory, stage } = await runFixture(root, "heal");
  const rows = [
    { kind: "run_phase", phase: "running", runtime: "claude-code", modelAccess: "login" },
    {
      kind: "usage",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 30,
      cacheWriteTokens: 0,
      costUsd: 0.1,
      costUnknown: true,
    },
    {
      kind: "heal_result",
      step: "login",
      actor: "user",
      outcome: "passed",
      mode: "review",
      sourceVersion: 1,
      cache: "pending",
      version: 2,
      runtime: "pi",
      model: "demo-model",
      modelAccess: "env",
      beforeShot: "shots/before.png",
      shot: "shots/after.png",
    },
    {
      kind: "heal_result",
      step: "legacy",
      actor: "user",
      outcome: "failed",
      mode: "review",
      sourceVersion: 1,
      cache: "unavailable",
      beforeShot: "../config.yaml",
    },
  ].map((e, i) => ({ ...e, by: "conductor", seq: i + 1, t: i * 1000 }));
  const log = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const metadata = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
  metadata.eventIndex = { bytes: Buffer.byteLength(log), count: 4, lastSeq: 4, lastT: 3000 };
  await writeFile(join(directory, "run.json"), JSON.stringify(metadata));
  await writeFile(join(directory, "events.ndjson"), log);
  await mkdir(join(stage, "shots"));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV3sAAAAASUVORK5CYII=",
    "base64"
  );
  await writeFile(join(stage, "shots/before.png"), png);
  await writeFile(join(stage, "shots/after.png"), "not an image");
  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  expect(await adapter.detail(context, "heal")).toMatchObject({
    kind: "success",
    data: {
      runtime: "claude-code",
      modelAccess: "login",
      usage: { cacheReadTokens: 30, cacheWriteTokens: 0, costUnknown: true },
      heals: [
        { runtime: "pi", model: "demo-model", modelAccess: "env", before: true, after: true },
        { runtime: null, model: null, modelAccess: null },
      ],
    },
  });
  expect(await adapter.shot(context, "heal", "3", "before")).toEqual(png);
  for (const [seq, side] of [
    ["3", "after"],
    ["4", "before"],
    ["2", "before"],
    ["3", "../before"],
  ])
    await expect(adapter.shot(context, "heal", seq, side)).rejects.toThrow();
  await expect(
    adapter.shot({ ...context, projectId: "other" }, "heal", "3", "before")
  ).rejects.toThrow();
  await writeFile(
    join(stage, "shots/before.png"),
    Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)])
  );
  await expect(adapter.shot(context, "heal", "3", "before")).rejects.toThrow();
  await rm(join(stage, "shots/before.png"));
  await symlink(join(root, "config.yaml"), join(stage, "shots/before.png"));
  await expect(adapter.shot(context, "heal", "3", "before")).rejects.toThrow();
});

it("exposes finding replay positions and ends the run stream without a flow verdict", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const directory = join(root, "runs", "explore");
  await mkdir(directory, { recursive: true });
  const events = [
    {
      seq: 1,
      t: 44,
      kind: "view_opened",
      actor: "explorer",
      by: "conductor",
      type: "page",
      url: "https://example.test",
      view: "page",
    },
    {
      seq: 2,
      t: 71,
      kind: "action",
      actor: "explorer",
      by: "agent",
      view: "page",
      tool: "report_finding",
      args: {},
      ok: true,
      ms: 1,
      shot: "shots/finding.png",
      shotMasked: true,
    },
  ]
    .map((e) => JSON.stringify(e) + "\n")
    .join("");
  await writeFile(join(directory, "events.ndjson"), events);
  const run = { id: "explore", flow: "Form usability", startedAt: 1000 };
  const eventIndex = { bytes: Buffer.byteLength(events), count: 2, lastSeq: 2, lastT: 71 };
  const exploration = { stop: "steps", finishedAt: run.startedAt - 500 };
  const findings = [
    {
      replay: { from: 44, to: 71, view: "page" },
      title: "Missing label",
      severity: "medium",
      category: "accessibility",
      reproductionSteps: ["Open form"],
      expected: "Visible label",
      description: "Empty label",
      eventSeqs: [2],
      shots: ["shots/finding.png"],
    },
  ];
  await writeFile(
    join(directory, "run.json"),
    JSON.stringify({ run, eventIndex, exploration, findings })
  );
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  await mkdir(join(directory, "stage/shots"), { recursive: true });
  await writeFile(join(directory, "stage/shots/finding.png"), png);
  const adapter = new RunAdapter(root, "fixture");
  const context = { principal: "local-owner", projectId: "fixture" } as const;
  expect(await adapter.detail(context, "explore")).toMatchObject({
    kind: "success",
    data: {
      status: { status: "explored" },
      runDuration: 0,
      exploration: {
        findings: [
          { seq: 2, replay: { to: 71 }, view: "page", title: "Missing label", shotMasked: true },
        ],
      },
    },
  });
  expect(await adapter.shot(context, "explore", "2", "after")).toEqual(png);
  expect(await adapter.streamPage(context, "explore", String(eventIndex.lastSeq))).toContain(
    '"finished":true'
  );
});

it("exports a selected failed step through the authorized Studio adapter", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  await runFixture(root);
  const adapter = new RunAdapter(root, "fixture");
  const context = { principal: "local-owner" as const, projectId: "fixture" };
  const query = new URLSearchParams({ format: "issue", step: "checkout", actor: "visitor" });
  const draft = await adapter.draft(context, "checkout", query);
  expect(draft.filename).toBe("issue.md");
  expect(draft.content).toContain("click Reserve");
  expect(draft.content).toContain("no passing artifact scan");
  expect(draft.content).not.toContain("ACTION_SENTINEL");
  query.set("format", "flow");
  expect((await adapter.draft(context, "checkout", query)).content).toContain("web.visible");
  await expect(
    adapter.draft({ ...context, projectId: "other" }, "checkout", query)
  ).rejects.toThrow("accessible");
  const path = join(root, "runs/checkout/run.json");
  const stored = JSON.parse(await readFile(path, "utf8"));
  stored.findings = [
    {
      category: "functional",
      severity: "high",
      title: "Checkout",
      description: "Receipt is missing",
      eventSeqs: [],
      shots: [],
    },
  ];
  await writeFile(path, JSON.stringify(stored));
  expect(await adapter.detail(context, "checkout")).toMatchObject({
    data: { findings: [{ index: 1, description: "Checkout. Receipt is missing" }] },
  });
  stored.run.metadata.artifactScan = { status: "secret-leak", files: {}, findings: [] };
  await writeFile(path, JSON.stringify(stored));
  await expect(adapter.draft(context, "checkout", query)).rejects.toMatchObject({
    constructor: (await import("@corvo/qa-inspect/server")).DraftUnavailable,
    message: expect.stringContaining("secret scan"),
  });
  query.set("finding", "1");
  await expect(adapter.draft(context, "checkout", query)).rejects.toThrow("selection");
});

it("checks idle time and typed text against what the recording shows", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  await runFixture(root, "plain");
  await runFixture(root, "typed", "web", { selfUpdate: true, typing: true });
  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  const plain = await adapter.detail(context, "plain");
  if (plain.kind !== "success") throw new Error("detail failed");
  // Idle from 4.4 s to 30.6 s and 32.4 s to 41.6 s, except where the recorded pointer moved
  // (10 s), the viewport changed (38 s) and the page text changed (39 s).
  const tail = [
    { start: 32400, end: 37700 },
    { start: 39300, end: 41600 },
  ];
  expect(plain.data.inactivity).toEqual([
    { start: 4400, end: 9700 },
    { start: 10300, end: 30600 },
    ...tail,
  ]);
  const typed = await adapter.detail(context, "typed");
  if (typed.kind !== "success") throw new Error("detail failed");
  // The page rewrote its own text at 18 s while the agent waited: that is not thinking time.
  expect(typed.data.inactivity).toEqual([
    { start: 10300, end: 17700 },
    { start: 18300, end: 30600 },
    ...tail,
  ]);
  // Shown: text the recording shows in the focused field while the stage ran the action, even
  // though the run log has it 850 ms later. Masked: a password field named "Code" (rrweb
  // recorded asterisks), keys typed with no known target, and a password the page copied into a
  // plain field: the copy is the same text, but keys never went to that field.
  expect(
    typed.data.actions?.filter((a) => a.kind === "type").map((a) => [a.name, a.label])
  ).toEqual([
    ["Name", 'Type "Ada"'],
    ["Code", 'Type "••••"'],
    [null, 'Type "••••"'],
    ["Reference", 'Type "••••"'],
  ]);
  expect(JSON.stringify(typed.data)).not.toMatch(/482913|hunter2|s3cret-pin/);
});

it("puts chapters on the page changes they belong to, and still proves typed text", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  // The page changes at 18 s on the stage's clock, which started 640 ms after the run's.
  const offset = 640,
    late = 180,
    change = 18000;
  const { directory } = await runFixture(root, "r1", "web", { selfUpdate: true, typing: true });
  const [log, meta] = ["events.ndjson", "run.json"].map((name) => join(directory, name));
  const stored = JSON.parse(await readFile(meta, "utf8"));
  const rows = (await readFile(log, "utf8"))
    .slice(0, stored.eventIndex.bytes)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const row of rows) {
    // Every action reached the run log late, so pairing it with the stage's copy misleads.
    row.t += offset + (row.kind === "action" ? late : 0);
    // This one was logged at its arrival, before the offset was known, which came out 30 ms high.
    if (row.target?.name === "Name") row.t = 5150 + offset - 30;
    // The second step starts as its page changes.
    if (row.step === "inspect") row.t = change + offset;
  }
  rows[0].t = 0;
  rows.push({ t: 0, by: "conductor", kind: "stage_clock", clock: { offset, error: 30 } });
  rows.sort((a, b) => a.t - b.t).forEach((row, i) => (row.seq = i + 1));
  const text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  Object.assign(stored.eventIndex, {
    bytes: Buffer.byteLength(text),
    count: rows.length,
    lastSeq: rows.length,
    lastT: rows.at(-1).t,
  });
  await writeFile(log, text);
  await writeFile(meta, JSON.stringify(stored));

  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  const detail = await adapter.detail(context, "r1");
  if (detail.kind !== "success") throw new Error("detail failed");
  const query = (extra = {}) => new URLSearchParams({ view: "web", ...extra });
  type Replay = ReplayView & { rows: ReplayEvent[]; warning: string | null };
  const view = (await adapter.replay(context, "r1", "index", query())) as Replay;
  expect(view.warning).toBeNull();
  const shown = [];
  for (const id of view.index.blocks.keys()) {
    const { rows } = (await adapter.replay(
      context,
      "r1",
      "block",
      query({ id: String(id) })
    )) as Replay;
    for (const row of rows)
      if (JSON.stringify(row.event).includes("Still checking stock"))
        shown.push(runTime(view, row));
  }
  const chapter = detail.data.steps.find((step) => step.id === "inspect")!;
  expect(shown).toEqual([chapter.seek]);
  expect(chapter.seek).toBe(change + offset);
  // Thinking resumes 300 ms after the pointer the recording shows moving at 10 s.
  expect(detail.data.inactivity).toContainEqual({ start: 10940, end: 18240 });
  // Actions pair with the stage's records as before: one plain field shown, the rest masked.
  expect(detail.data.actions?.filter((a) => a.kind === "type").map((a) => a.label)).toEqual([
    'Type "Ada"',
    ...Array(3).fill('Type "••••"'),
  ]);
});

it("keeps the other views' page changes when one view's recording cannot be read", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const { stage } = await multiViewFixture(root, "damaged");
  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  const healthy = await adapter.detail(context, "damaged");
  if (healthy.kind !== "success") throw new Error("detail failed");
  // Every view's clock text changes all the time, so no stretch is idle on screen.
  expect(healthy.data.inactivity).toEqual([]);
  await writeFile(join(stage, "views/alice.web/index.json"), "corrupt");
  const damaged = await adapter.detail(context, "damaged");
  if (damaged.kind !== "success") throw new Error("detail failed");
  // The run log alone has a long wait, but the readable views still show the page changing.
  expect(damaged.data.inactivity).toEqual([]);
});

/** What the browser gets for typed actions: every step list label and caption, and the raw JSON. */
async function typedDetail(
  extras: NonNullable<Parameters<typeof runFixture>[3]>,
  damage: (stage: string) => Promise<void> = async () => {}
) {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const { stage } = await runFixture(root, "typed", "web", extras);
  await damage(stage);
  const detail = await new RunAdapter(root, "fixture").detail(
    { principal: "local-owner", projectId: "fixture" },
    "typed"
  );
  if (detail.kind !== "success") throw new Error("detail failed");
  const actions = detail.data.actions?.filter((a) => a.kind === "type") ?? [];
  return { captions: actions.map((a) => actionCaption(a)), json: JSON.stringify(detail.data) };
}
const rrweb = (timestamp: number, data: object) => ({ type: 3, timestamp, data });
const focusOn = (timestamp: number, id: number) => rrweb(timestamp, { source: 2, type: 5, id });
const valueOf = (timestamp: number, id: number, text: string) =>
  rrweb(timestamp, { source: 5, id, text, isChecked: false });

it("masks typed text in detail and captions when the recording misses part of the action", async () => {
  const NAME = 'Type "Ada" in “Name”',
    MASKED = 'Type "••••" in “Name”';
  // Ada is typed at 5.1 s; the action's window runs 4.75-5.45 s, over blocks 2, 3 and 4.
  const extras = {
    typing: {
      records: [105200, 105400, 105460].map((t) => rrweb(t, { source: 3, id: 10, x: 0, y: 1 })),
    },
    splits: [105050, 105150, 105300, 106000],
  };
  const whole = await typedDetail(extras);
  expect(whole.captions[0]).toBe(NAME);
  for (const block of ["000003", "000004"]) {
    const damaged = await typedDetail(extras, (stage) =>
      writeFile(join(stage, `views/web/${block}.ndjson.gz`), "corrupt")
    );
    expect([block, damaged.captions[0]]).toEqual([block, MASKED]);
    expect(damaged.json).not.toContain("Ada");
  }
  // A block after the window does not matter.
  const later = await typedDetail(extras, (stage) =>
    writeFile(join(stage, "views/web/000005.ndjson.gz"), "corrupt")
  );
  expect(later.captions[0]).toBe(NAME);
  // The manifest saying that events were lost counts as well.
  const lost = await typedDetail(extras, async (stage) => {
    const path = join(stage, "manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    manifest.views[0].segments[0].missing = ["resource-limit"];
    await writeFile(path, JSON.stringify(manifest));
  });
  expect(lost.captions[0]).toBe(MASKED);
  // The recording's last stop: the window ends at 5.45 s.
  for (const [t, caption] of [
    [5500, NAME],
    [5400, MASKED],
    [4000, MASKED],
  ] as const) {
    const stopped = await typedDetail(extras, async (stage) => {
      const path = join(stage, "events.ndjson");
      const rows = (await readFile(path, "utf8")).trim().split("\n");
      const start = JSON.parse(rows[0]);
      rows.push(JSON.stringify({ ...start, kind: "record_stopped", seq: rows.length + 1, t }));
      await writeFile(path, rows.join("\n") + "\n");
    });
    expect([t, stopped.captions[0]]).toEqual([t, caption]);
  }
  // So does a block summary that reached its limit within the window.
  const truncated = await typedDetail({
    typing: { records: Array.from({ length: MAX_KEY_EVENTS }, () => focusOn(105200, 24)) },
  });
  expect(truncated.captions[0]).toBe(MASKED);
  expect(truncated.json).not.toContain("Ada");
});

it("masks typed text in detail and captions for fields with sensitive attributes", async () => {
  const type = (attributes: Record<string, string>, name: string | null = "Quantity") =>
    typedDetail({
      typing: {
        fields: [[25, attributes]],
        records: [focusOn(109400, 25), valueOf(109400, 25, "739154")],
        actions: [[9500, 9450, "screen_type", { text: "739154" }, name]],
      },
    });
  const plain = await type({ name: "quantity" });
  expect(plain.captions[4]).toBe('Type "739154" in “Quantity”');
  // The stage names the field by its label. A sensitive one, or none at all, is never overruled by
  // attributes that look plain.
  for (const name of ["Verification code", null]) {
    const { captions, json } = await type({ name: "quantity" }, name);
    expect(captions[4]).toMatch(/^Type "••••"/);
    expect(json).not.toContain("739154");
  }
  for (const attributes of [
    { autocomplete: "one-time-code" },
    { autocomplete: "cc-number" },
    { name: "otp_code" },
    { id: "cardNumber" },
  ] as Record<string, string>[]) {
    const { captions, json } = await type(attributes);
    expect([attributes, captions[4]]).toEqual([attributes, 'Type "••••" in “Quantity”']);
    expect(json).not.toContain("739154");
  }
});

it("names only whole known keys in detail, even when the press failed", async () => {
  const press = async (key: string, failed: boolean) => {
    const { json } = await typedDetail(
      { typing: { actions: [[9500, 9450, "web_press", { ref: "e5", key }, "Summary"]] } },
      async (stage) => {
        if (!failed) return;
        const run = join(stage, "..");
        const log = await readFile(join(run, "events.ndjson"), "utf8");
        const changed = log.replace(/^(.*"web_press".*)"ok":true/m, '$1"ok":false');
        expect(changed).not.toBe(log);
        await writeFile(join(run, "events.ndjson"), changed);
        const meta = JSON.parse(await readFile(join(run, "run.json"), "utf8"));
        meta.eventIndex.bytes += changed.length - log.length;
        await writeFile(join(run, "run.json"), JSON.stringify(meta));
      }
    );
    return json;
  };
  expect(await press("Control+a", false)).toContain('"label":"Press Control+a"');
  expect(await press("Enter", true)).toContain('"label":"Press Enter (failed)"');
  for (const key of ["Control+token=739154", "Control+739154", "Enter 739154"]) {
    const json = await press(key, true);
    expect(json).toContain('"label":"Press •••• (failed)"');
    expect(json).not.toContain("739154");
  }
});

it("masks typed text in detail and captions unless one stage record matches the action", async () => {
  const again = [9500, 9450, "web_fill", { ref: "e5", value: "Grace" }, "Summary"];
  const records = [focusOn(109400, 24), valueOf(109400, 24, "Grace")];
  const once = await typedDetail({ typing: { records, actions: [again] } });
  expect(once.captions[4]).toBe('Type "Grace" in “Summary”');
  // The same call logged twice: neither copy can be told apart.
  const twice = await typedDetail({
    typing: { records, actions: [again, [11500, 11450, ...again.slice(2)]] },
  });
  expect(twice.captions.slice(4)).toEqual(Array(2).fill('Type "••••" in “Summary”'));
  expect(twice.json).not.toContain("Grace");
  // Another typing action ran at the same time, and the recording shows one field taking text.
  const parallel = await typedDetail({
    typing: {
      records,
      actions: [again, [9550, 9440, "screen_type", { text: "Hopper" }, null]],
    },
  });
  expect(parallel.captions.slice(4)).toEqual(['Type "••••" in “Summary”', 'Type "••••"']);
  // The stage's record in its place is about another element, or other text.
  for (const change of [
    { target: { layer: "semantic", role: "textbox", name: "Elsewhere" } },
    { args: { ref: "e5", value: "***" } },
  ]) {
    const other = await typedDetail({ typing: { records, actions: [again] } }, async (stage) => {
      const path = join(stage, "events.ndjson");
      const rows = (await readFile(path, "utf8")).trim().split("\n");
      rows.push(JSON.stringify({ ...JSON.parse(rows.pop()!), ...change }));
      await writeFile(path, rows.join("\n") + "\n");
    });
    expect(other.captions[4]).toBe('Type "••••" in “Summary”');
    expect(other.json).not.toContain("Grace");
  }
});

it("tells someone watching a live run that it has been aligned as soon as it is logged", async () => {
  const root = await mkdtemp(join(process.cwd(), ".next-run-test-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: fixture\n");
  const id = "run_00000000-0000-4000-8000-000000000001";
  const { directory } = await multiViewFixture(root, id, {
    live: true,
    clock: { unavailable: "measuring" },
  });
  const adapter = new RunAdapter(root, "fixture"),
    context = { principal: "local-owner", projectId: "fixture" } as const;
  const read = async () => {
    const detail = await adapter.detail(context, id);
    if (detail.kind !== "success") throw new Error("detail failed");
    return detail.data;
  };
  const measuring = await read();
  // Bob's last frame is at 29640 on its own clock; Alice's, at 29950, is the last of all.
  expect(measuring).toMatchObject({ clock: { basis: "recording" }, duration: 29_950 });
  expect(measuring.runDuration).toBeNull();
  const page = async (cursor: number) => adapter.streamPage(context, id, String(cursor));
  const seen = Number((await page(0)).match(/^id: (\d+)\n(?!.*^id: )/ms)![1]);
  expect(await page(seen)).not.toContain("event: committed");
  // No new phase, no other event.
  await settleClock(directory, "measured");
  expect(await page(seen)).toContain('"kind":"stage_clock"');
  const measured = await read();
  expect(measured).toMatchObject({
    clock: { basis: "run", offset: 640 },
    duration: 640 + 29_950,
    // The page's clock changes all the time, so playing stays at real speed.
    inactivity: [],
  });
  expect(measured.recordings.find((r) => r.view === "bob.web")!.interval).toMatchObject({
    openedAt: 980,
  });
});
