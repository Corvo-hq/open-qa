import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RunAdapter } from "./run-adapter";
import { runFixture } from "../scripts/run-fixture.mjs";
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
        findings: [{ seq: 2, replay: { to: 71 }, view: "page", title: "Missing label" }],
      },
    },
  });
  expect(await adapter.shot(context, "explore", "2", "after")).toEqual(png);
  expect(await adapter.streamPage(context, "explore", String(eventIndex.lastSeq))).toContain(
    '"finished":true'
  );
});
