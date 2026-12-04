import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { QaDatabase, migrateQa, postgresNow } from "./database";
import { postgresFixture } from "./testing/postgres";
import { PgFlowStatus } from "./flow-status";
import { PgResultNotifications } from "../worker/result-notifications";
import type { ResultTransports } from "../result-notifier";
import { PgTrialAudit } from "./trial-audit";
import { buildResultTrace, resultCaseId } from "../result-trace";
import { quarantineCommand } from "../quarantine-command";
import {
  compile,
  parseFlow,
  quarantinePolicySchema,
  type ClassificationStore,
} from "@corvo/qa-engine";
import type { Classification } from "@corvo/qa-engine/protocol";
import { FakeExecutor, FakeStage, MemoryRunStore, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { createEngine } from "../engine";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runCommand, type RunAdapters } from "../run-command";
import { exportCommand } from "../export-command";
import { loadFlowDocuments } from "../flow-loader";
import { lifecycleCommand } from "../lifecycle-command";
import { createCli } from "../cli-program";
import { PgRunStore } from "../adapters/pg-run-store";
import { MemoryEventObjects } from "./testing/event-objects";
import { summarizeTrial } from "../trial-audit";

let fixture: Awaited<ReturnType<typeof postgresFixture>>;
let a: QaDatabase;
let b: QaDatabase;
const send = vi.fn<ResultTransports["discord"]["send"]>(async () => {});
const status = vi.fn<ResultTransports["github"]["status"]>(async () => {});
const transports: ResultTransports = {
  discord: { send },
  github: {
    appId: 1,
    status,
    comments: async () => ({ comments: [] }),
    createComment: vi.fn(async () => {}),
    updateComment: vi.fn(async () => {}),
  },
};
const delivery = (db = a) =>
  new PgResultNotifications(db, {
    projects: ["project"],
    transports: () => transports,
    presentation: async () => ({ publicOrigins: [], runs: {} }),
    onError: () => {},
  });
// Quarantine applies to active flows; these cases adopt each flow before recording it.
class ActiveFlowStatus extends PgFlowStatus {
  override async record(input: Parameters<PgFlowStatus["record"]>[0]) {
    await this.baseline([input.flow], "baseline-test");
    return super.record(input);
  }
}
const store = (db = a, project = "project") => new ActiveFlowStatus(db, project);
const testRevision = "a".repeat(64);
const record = (
  id: string,
  category: "flaky" | "env" | null = "flaky",
  flow = "public-site.home"
) =>
  store().record({
    flow,
    executionId: id,
    category,
    verdict: "passed",
    owner: "qa-owner",
    revision: testRevision,
    quarantine: { target: "local" },
  });

async function releaseEvidence(
  flow = "public-site.home",
  evidenceAt?: number,
  revision = testRevision,
  targetRevision: string | null = null
) {
  const generation = (await store().get(flow))!.generation!;
  const batchId = `release-batch-${generation}`;
  const caseId = resultCaseId("project", flow);
  const groupId = `trial:${batchId}:${caseId}`;
  const audit = new PgTrialAudit(a, "project");
  const now = evidenceAt ?? (await postgresNow(a.pool));
  await audit.create({
    schemaVersion: 1,
    groupId,
    batchId,
    caseId,
    projectId: "project",
    flow,
    generation,
    caseRevision: revision,
    target: "local",
    targetRevision,
    planned: 3,
    startedAt: now,
    environment: {},
    quarantinePolicy: {
      flakyStreak: 3,
      expiresAfterHours: 720,
      evidenceMaxAgeHours: 168,
      minimumPassedTrials: 3,
    },
  });
  for (let index = 1; index <= 3; index++) {
    const attemptId = `evidence-${generation}-${index}`;
    await audit.append(groupId, {
      kind: "attempt-started",
      trace: buildResultTrace({
        projectId: "project",
        flow,
        attemptId,
        batchId,
        caseRevision: revision,
        target: "local",
        targetRevision,
        parameters: {},
        trial: { groupId, count: 3, index },
      }),
    });
    await audit.append(groupId, {
      kind: "attempt-finished",
      attemptId,
      at: now,
      verdict: "passed",
    });
    await audit.append(groupId, { kind: "trial-finished", attemptId, index, quarantined: true });
  }
  await audit.append(groupId, { kind: "group-finished", at: now });
  return {
    generation,
    groupId,
    actor: "qa-operator",
    caseId,
    revision,
    targetRevision,
    reason: "Fix verified by three clean trials",
    policy: quarantinePolicySchema.parse({ releaseActors: ["qa-operator"] }),
  };
}

async function seedQuarantine(flow: string, enteredAt: number) {
  const expiresAt = enteredAt + 30 * 24 * 3600_000;
  await a.pool.query(
    "INSERT INTO qa.flow_statuses(project_id,flow,status,generation) VALUES('project',$1,'quarantined',1)",
    [flow]
  );
  await a.pool.query(
    "INSERT INTO qa.audit_decisions(project_id,subject,key,document) VALUES('project',$1,'entry:1',$2)",
    [
      `quarantine:${flow}`,
      {
        schemaVersion: 1,
        action: "quarantine-entered",
        generation: 1,
        actor: "open-qa",
        at: enteredAt,
        expiresAt: expiresAt,
        owner: null,
        reason: "Synthetic quarantine",
        fixIssue: null,
        caseId: resultCaseId("project", flow),
        revision: testRevision,
        target: "local",
        evidence: { attemptId: "synthetic-attempt" },
      },
    ]
  );
  return expiresAt;
}

async function seedLegacyQuarantine() {
  await a.pool.query(
    "INSERT INTO qa.flow_statuses(project_id,flow,status) VALUES('project','smoke','quarantined')"
  );
}

type RepeatOptions = {
  count?: number;
  flaky?: boolean;
  failFirst?: boolean;
  cancelAt?: number;
  cli?: boolean;
  local?: boolean;
  onFirstStage?: () => Promise<void>;
};
async function withRepeatFixture(
  minimumPassedTrials: number,
  use: (fixture: {
    root: string;
    runs: PgRunStore;
    lines: string[];
    repeat: (options?: RepeatOptions) => Promise<void>;
    printed: MockInstance<typeof console.log>;
  }) => Promise<void>
) {
  if (!fixture) throw new Error("PostgreSQL fixture is unavailable");
  const root = await mkdtemp(join(tmpdir(), "qa-repeat-policy-"));
  const saved = new Map<string, Classification>();
  const classifications: ClassificationStore = {
    saveClassification: async (id, value) => {
      saved.set(id, value);
    },
    getClassification: async (id) => ({ classification: saved.get(id) ?? null, labels: [] }),
    labelClassification: async () => {
      throw new Error("No labels in fixture");
    },
  };
  const exitCode = process.exitCode;
  vi.stubEnv("QA_DATABASE_URL", fixture.url);
  const printed = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await writeFile(
      join(root, "config.yaml"),
      JSON.stringify({
        projectId: "project",
        targets: {
          local: { url: "http://localhost:3000", allow: ["localhost"], revision: "a".repeat(40) },
        },
        quarantine: { minimumPassedTrials, releaseActors: [userInfo().username] },
      })
    );
    const directory = join(root, "nested");
    await mkdir(directory);
    const file = join(directory, "smoke.flow.yaml");
    await writeFile(
      file,
      JSON.stringify({
        key: "smoke",
        tier: "T1",
        name: "Smoke",
        story: "Read",
        record: [],
        actors: { visitor: { views: ["web"] } },
        views: { web: { surface: "web" } },
        steps: [{ do: "Read", expect: [{ "web.visible": { text: "Hello" } }] }],
      })
    );
    const runs = new PgRunStore(a, "project", new MemoryEventObjects());
    const lines: string[] = [];
    const repeat = async ({
      count = 3,
      flaky = false,
      failFirst = false,
      cancelAt,
      cli = false,
      local = false,
      onFirstStage,
    }: RepeatOptions = {}) => {
      let stages = 0;
      let sessions = 0;
      const controller = new AbortController();
      const executor = new FakeExecutor();
      const provision = executor.provision.bind(executor);
      executor.provision = async (...args) => {
        const handle = await provision(...args);
        if (executor.handles.length === 1) await onFirstStage?.();
        return handle;
      };
      const adapters: RunAdapters = {
        classifications,
        ...(!local && { runStore: runs }),
        executor,
        signal: controller.signal,
        runtime: {
          id: "scripted",
          start(options, signal) {
            const session = ++sessions;
            return new ScriptedRuntime([
              [
                {
                  kind: "usage",
                  inputTokens: 1,
                  outputTokens: 1,
                  model: {
                    provider: "fixture",
                    model: "stable-alias",
                    deployment: `fixture-${session}`,
                    seed: "unsupported",
                    billingVersion: null,
                    parameters: { imageFallback: session % 2 === 0 },
                  },
                },
                { kind: "turn_end", reason: "done" },
              ],
            ]).start(options, signal);
          },
        },
        connectStage: () => {
          stages++;
          const stage = new FakeStage(undefined, [
            { passed: !(failFirst && stages === 1) && (!flaky || stages % 2 === 0), evidence: {} },
          ]);
          if (stages === cancelAt)
            vi.spyOn(stage, "expect").mockImplementation(async () => {
              controller.abort();
              throw controller.signal.reason;
            });
          return stage;
        },
        output: (line) => lines.push(line),
      };
      if (cli) {
        await createCli({
          run: (path, options) => runCommand(path, options, adapters),
        }).parseAsync(["node", "qa", "run", file, "--root", root, "--repeat", String(count)]);
        expect(process.exitCode, lines.join("\n")).toBe(0);
      } else {
        await expect(
          runCommand(file, { root, repeat: count, ...(failFirst && { retries: 0 }) }, adapters)
        ).resolves.toBe(cancelAt === undefined ? 0 : 1);
      }
      expect(stages).toBe(cancelAt ?? (flaky ? count * 2 : count));
    };
    await use({ root, runs, repeat, lines, printed });
  } finally {
    vi.unstubAllEnvs();
    printed.mockRestore();
    process.exitCode = exitCode;
    await rm(root, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  fixture = await postgresFixture();
  if (!fixture) throw new Error("Flow status tests require local Docker PostgreSQL");
  a = new QaDatabase(fixture.url);
  b = new QaDatabase(fixture.url);
  await migrateQa(a);
}, 120_000);
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await fixture?.cleanup();
});
describe("persistent flow quarantine", () => {
  beforeEach(async () => {
    await a.pool.query(
      "TRUNCATE qa.audit_decisions,qa.trial_groups,qa.flow_statuses,qa.flow_results,qa.quarantine_notifications,qa.batches,qa.runs CASCADE"
    );
    vi.clearAllMocks();
  });
  it("resets on pass, counts each completed execution once across connections, and isolates projects", async () => {
    await record("one");
    await record("two");
    await record("pass", null);
    expect(await store().get("public-site.home")).toMatchObject({
      status: "active",
      flakyStreak: 0,
    });
    await record("three");
    await record("four");
    await Promise.all([
      record("five"),
      store(b).record({
        flow: "public-site.home",
        executionId: "five",
        verdict: "passed",
        category: "flaky",
      }),
    ]);
    expect(await store(b).get("public-site.home")).toMatchObject({
      status: "quarantined",
      flakyStreak: 3,
      owner: "qa-owner",
    });
    expect(await store(a, "other").list()).toEqual([]);
    expect((await a.pool.query("SELECT * FROM qa.quarantine_notifications")).rowCount).toBe(1);
    await record("six", null);
    expect(await store().get("public-site.home")).toMatchObject({
      status: "quarantined",
      flakyStreak: 0,
    });
  });
  it("sends one owner entry notice, suppresses quarantined results, and completes a non-blocking commit status", async () => {
    await record("one");
    await record("two");
    await record("three");
    await a.pool.query(
      "INSERT INTO qa.batches(project_id,id,trigger) VALUES('project','batch','staging')"
    );
    await a.pool.query(
      "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES('project','three','batch','public-site.home',0,'failed')"
    );
    await a.pool.query(
      "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) VALUES('project','job','three','done',clock_timestamp())"
    );
    await delivery().enqueue("project", "batch", {
      source: "staging",
      target: "staging",
      commit: "a".repeat(40),
      repository: "example/product",
    });
    await Promise.all([delivery().drain(), delivery(b).drain()]);
    await delivery().drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      content: expect.stringContaining("qa-owner"),
      allowedMentions: { parse: [] },
    });
    expect(status).toHaveBeenCalledTimes(1);
    expect(status.mock.calls[0]?.[0]).toMatchObject({
      state: "success",
      description: expect.stringContaining("1 quarantined"),
    });
    expect(
      (await a.pool.query("SELECT verdict FROM qa.runs WHERE id='three'")).rows[0].verdict
    ).toBe("failed");
    // A later release cannot make this historical result blocking or noisy.
    expect(await store().release("public-site.home", await releaseEvidence())).toMatchObject({
      ok: true,
    });
    expect(await record("three")).toEqual({ quarantined: true, status: "active" });
    await delivery().drain();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("quarantines on the third actual classified retry and suppresses engine notifications immediately", async () => {
    const plan = compile(
      parseFlow({
        key: "smoke",
        tier: "T1",
        name: "Smoke",
        story: "Read page",
        record: [],
        actors: { visitor: { views: ["web"] } },
        views: { web: { surface: "web" } },
        steps: [{ do: "Read page", expect: [{ "web.visible": { text: "Hello" } }] }],
      })
    );
    const saved = new Map<string, Classification>();
    const classifications: ClassificationStore = {
      saveClassification: async (id, value) => {
        saved.set(id, value);
      },
      getClassification: async (id) => ({ classification: saved.get(id) ?? null, labels: [] }),
      labelClassification: async () => {
        throw new Error("No manual labels in this fixture");
      },
    };
    const notify = vi.fn(async () => {});
    const runs = new MemoryRunStore();
    for (let execution = 1; execution <= 4; execution++) {
      let attempt = 0;
      const result = await createEngine({
        root: ".",
        target: { url: "https://example.test" },
        brief: { qaMd: "Fixture", personas: {} },
        executor: new FakeExecutor(),
        connectStage: () => new FakeStage(undefined, [{ passed: ++attempt === 2, evidence: {} }]),
        runtime: new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]),
        credentials: { resolve: async () => ({ mode: "inherit-login" }) },
        runStore: runs,
        classifications,
        targetRevision: async () => "a".repeat(40),
        flowStatus: store(),
        notifier: { notify },
        classificationOwners: { flowOwner: "owner", areaOwner: "area" },
        retries: 1,
        replay: "off",
        replayCache: {
          latest: async () => undefined,
          history: async () => [],
          append: async (entry) => ({ ...entry, version: 1 }),
        },
      }).run(plan);
      expect(result).toMatchObject({
        verdict: "passed",
        category: "flaky",
        quarantined: execution >= 3,
      });
      expect(result.runs).toHaveLength(2);
    }
    expect(notify).toHaveBeenCalledTimes(2);
    expect(await runs.listRuns(20)).toHaveLength(8);
    await delivery().drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0].content).toContain("Owner: owner");
    expect(await store().get("smoke")).toMatchObject({ status: "quarantined", flakyStreak: 4 });
  });
  it("quarantines during a PostgreSQL CLI repeat and automatically releases on the next repeat", async () => {
    await withRepeatFixture(3, async ({ runs, lines, repeat }) => {
      await store().baseline(["smoke"], "baseline-test");
      const before = await postgresNow(a.pool);
      await repeat({ flaky: true, cli: true });
      expect(await runs.listRuns(20)).toHaveLength(6);
      expect(lines.filter((line) => line.includes("result is non-blocking"))).toHaveLength(1);
      expect(await store().get("smoke")).toMatchObject({
        flakyStreak: 3,
        status: "quarantined",
        generation: 1,
        latestRepeat: {
          requested: 3,
          runs: Array.from({ length: 3 }, () =>
            expect.objectContaining({ category: "flaky", verdict: "passed" })
          ),
        },
      });
      expect((await a.pool.query("SELECT * FROM qa.quarantine_notifications")).rowCount).toBe(1);
      await repeat({ cli: true });
      expect(await runs.listRuns(20)).toHaveLength(9);
      const audit = new PgTrialAudit(a, "project");
      const [evidence, beforeQuarantine] = await audit.list("smoke");
      expect(beforeQuarantine?.generation).toBe(0);
      expect(evidence?.generation).toBe(1);
      const summary = summarizeTrial((await audit.get(evidence!.groupId))!);
      expect(summary).toMatchObject({
        first: { passed: 3, n: 3 },
        final: { passed: 3, n: 3 },
        confidence: { comparable: true, mixed: false },
      });
      expect(
        summary.trials.map(({ attempts }) => attempts[0]?.result?.audit?.usage[0]?.model)
      ).toEqual(
        [1, 2, 3].map((session) =>
          expect.objectContaining({
            deployment: `fixture-${session}`,
            parameters: expect.objectContaining({ imageFallback: session % 2 === 0 }),
          })
        )
      );
      expect(await store().get("smoke")).toMatchObject({ status: "active", flakyStreak: 0 });
      expect(lines).toContain("  smoke · quarantine released automatically");
      const receipts = await store().quarantineHistory("smoke");
      expect(receipts).toHaveLength(3);
      expect(receipts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            mode: "automatic",
            decision: "generation-mismatch",
            evidence: { groupId: beforeQuarantine!.groupId },
          }),
          expect.objectContaining({
            action: "quarantine-release",
            mode: "automatic",
            decision: "released",
            reason: null,
            legacy: false,
            overdue: false,
            dbUser: (await a.pool.query("SELECT session_user AS name")).rows[0]!.name,
            host: hostname(),
            evidence: { groupId: evidence!.groupId },
            conditions: expect.objectContaining({
              trials: expect.objectContaining({
                firstPassed: 3,
                firstEligible: 3,
                finalPassed: 3,
                finalEligible: 3,
              }),
            }),
          }),
        ])
      );
      const after = await postgresNow(a.pool);
      for (const { at } of receipts as { at: number }[]) {
        expect(at).toBeGreaterThanOrEqual(before);
        expect(at).toBeLessThanOrEqual(after);
      }
    });
  });
  it("releases a legacy quarantine only when all eligible outcomes pass and the threshold is met", async () => {
    await withRepeatFixture(2, async ({ repeat, lines }) => {
      await seedLegacyQuarantine();
      await repeat({ count: 1 });
      expect(await store().get("smoke")).toMatchObject({ status: "quarantined", generation: 0 });
      expect(lines).toContain(
        "  smoke · automatic quarantine release denied · trial-policy-not-met"
      );
      await repeat({ count: 3, failFirst: true });
      expect(await store().get("smoke")).toMatchObject({ status: "quarantined", generation: 0 });
      await repeat({ count: 2, flaky: true });
      expect(await store().get("smoke")).toMatchObject({ status: "quarantined", generation: 0 });
      await repeat({ count: 2 });
      expect(
        await store().get("smoke"),
        JSON.stringify(await store().quarantineHistory("smoke"))
      ).toMatchObject({ status: "active", generation: 0 });
      const legacy = {
        mode: "automatic",
        legacy: true,
        overdue: null,
        reason: null,
        generation: 0,
      };
      expect(await store().quarantineHistory("smoke")).toEqual([
        expect.objectContaining({
          ...legacy,
          decision: "trial-policy-not-met",
          conditions: expect.objectContaining({
            entry: null,
            trials: expect.objectContaining({ finalPassed: 1, finalEligible: 1 }),
          }),
        }),
        expect.objectContaining({
          ...legacy,
          decision: "trial-policy-not-met",
          conditions: expect.objectContaining({
            entry: null,
            trials: expect.objectContaining({ finalPassed: 2, finalEligible: 3 }),
          }),
        }),
        expect.objectContaining({
          ...legacy,
          decision: "trial-policy-not-met",
          conditions: expect.objectContaining({
            entry: null,
            trials: expect.objectContaining({
              firstPassed: 0,
              firstEligible: 2,
              finalPassed: 2,
              finalEligible: 2,
            }),
          }),
        }),
        expect.objectContaining({
          ...legacy,
          decision: "released",
          conditions: expect.objectContaining({
            entry: null,
            trials: expect.objectContaining({
              firstPassed: 2,
              firstEligible: 2,
              finalPassed: 2,
              finalEligible: 2,
            }),
          }),
        }),
      ]);
    });
  });

  it.each([2, 3])("denies automatic release when trial 2 of %i is canceled", async (count) => {
    await withRepeatFixture(1, async ({ repeat, lines }) => {
      await seedLegacyQuarantine();
      await repeat({ count, cancelAt: 2 });

      const audit = new PgTrialAudit(a, "project");
      const [group] = await audit.list("smoke");
      const summary = summarizeTrial((await audit.get(group!.groupId))!);
      expect(summary).toMatchObject({
        completed: 2,
        final: { passed: 1, n: 1 },
        counts: { canceled: 1, notRun: count - 2 },
      });
      expect(await store().get("smoke")).toMatchObject({
        status: "quarantined",
        latestRepeat: {
          requested: count,
          runs: [
            expect.objectContaining({ verdict: "passed" }),
            expect.objectContaining({ verdict: "canceled" }),
          ],
        },
      });
      expect(await store().quarantineHistory("smoke")).toMatchObject([
        {
          mode: "automatic",
          decision: "trial-incomplete-or-expired",
          evidence: { groupId: group!.groupId },
        },
      ]);
      expect(lines).toContain(
        "  smoke · automatic quarantine release denied · trial-incomplete-or-expired"
      );
    });
  });

  it("shows overdue quarantines in the list, HTML and CTRF CI summary and releases them on repeat", async () => {
    await withRepeatFixture(3, async ({ root, repeat, printed }) => {
      const expiresAt = await seedQuarantine(
        "smoke",
        (await postgresNow(a.pool)) - 31 * 24 * 3600_000
      );
      const lines: string[] = [];
      const output = (line: string) => lines.push(line);
      await quarantineCommand("list", undefined, { root }, { output });
      expect(lines[0]).toContain("smoke · quarantined · overdue");
      lines.length = 0;
      await quarantineCommand("list", undefined, { root, flow: "smoke" }, { output });
      expect(JSON.parse(lines[0]!)).toMatchObject({ flow: "smoke", overdue: true, expiresAt });

      await repeat({ count: 1 });
      const batch = (await new PgTrialAudit(a, "project").list("smoke"))[0]!.batchId;
      await exportCommand(batch, { root, batch: true, postgres: true });
      const summary = () =>
        JSON.parse(String(printed.mock.lastCall?.[0])).results.summary.extra.openQa;
      expect(summary().quarantineOverdue).toEqual([{ flow: "smoke", expiresAt }]);

      await repeat({ local: true });
      const [newest] = await new PgTrialAudit(a, "project").list("smoke");
      const runId = (await store().get("smoke"))!.latestRepeat!.runs.at(-1)!.runId;
      const html = await readFile(join(root, "runs", runId, "report.html"), "utf8");
      expect(html).toContain(`"quarantineOverdueSince":${expiresAt}`);
      await exportCommand(newest!.batchId, { root, batch: true });
      expect(summary().quarantineOverdue).toEqual([{ flow: "smoke", expiresAt }]);

      expect(
        await store().get("smoke"),
        JSON.stringify(await store().quarantineHistory("smoke"))
      ).toMatchObject({ status: "active", generation: 1 });
      expect((await store().quarantineHistory("smoke")).at(-1)).toMatchObject({
        decision: "released",
        mode: "automatic",
        overdue: true,
        legacy: false,
        evidence: { groupId: newest!.groupId },
      });
      await exportCommand(batch, { root, batch: true, postgres: true });
      expect(summary().quarantineOverdue).toBeUndefined();
    });
  });

  it("serializes competing PostgreSQL repeats and records each release decision", async () => {
    await withRepeatFixture(3, async ({ repeat, lines }) => {
      await seedLegacyQuarantine();
      let resolveBothStarted!: () => void;
      const bothStarted = new Promise<void>((resolve) => {
        resolveBothStarted = resolve;
      });
      let started = 0;
      const onFirstStage = async () => {
        if (++started === 2) resolveBothStarted();
        await bothStarted;
      };
      await Promise.all([repeat({ onFirstStage }), repeat({ onFirstStage })]);
      expect(await store().get("smoke"), lines.join("\n")).toMatchObject({
        status: "active",
        generation: 0,
        flakyStreak: 0,
      });
      const receipts = (await store().quarantineHistory("smoke")) as {
        decision: string;
        evidence: { groupId: string };
      }[];
      const groups = await new PgTrialAudit(a, "project").list("smoke");
      expect(receipts.map(({ decision }) => decision).sort()).toEqual([
        "not-quarantined",
        "released",
      ]);
      expect(receipts.map(({ evidence }) => evidence.groupId).sort()).toEqual(
        groups.map(({ groupId }) => groupId).sort()
      );
      expect(receipts).toEqual(
        Array.from({ length: 2 }, () =>
          expect.objectContaining({
            mode: "automatic",
            legacy: true,
            conditions: expect.objectContaining({ entry: null }),
          })
        )
      );
    });
  });

  it("manually releases legacy quarantine through the CLI without a reason", async () => {
    await withRepeatFixture(3, async ({ root }) => {
      await seedLegacyQuarantine();
      const [document] = await loadFlowDocuments(root, root, () => {});
      const evidence = await releaseEvidence(
        "smoke",
        undefined,
        document!.definitions.flow.sha256,
        "a".repeat(40)
      );
      await expect(
        quarantineCommand("release", "smoke", { root, group: evidence.groupId })
      ).resolves.toBe(1);
      expect(await store().get("smoke")).toMatchObject({ status: "quarantined" });
      const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          cli,
          "quarantine",
          "release",
          "smoke",
          "--root",
          root,
          "--group",
          evidence.groupId,
          "--generation",
          "0",
        ],
        { timeout: 30_000 }
      );
      expect(stdout).toContain("smoke · active · flaky streak reset");
      expect((await store().quarantineHistory("smoke")).at(-1)).toMatchObject({
        mode: "manual",
        legacy: true,
        reason: null,
        decision: "released",
        evidence: { groupId: evidence.groupId },
      });
    });
  }, 45_000);

  it("retries an entry notification without re-enqueuing it and allows one new notice after release", async () => {
    await record("one");
    await record("two");
    await record("three");
    send.mockRejectedValueOnce(new Error("private transport details"));
    await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
    expect(
      (await a.pool.query("SELECT attempts,completed_at FROM qa.quarantine_notifications")).rows[0]
    ).toMatchObject({ attempts: 1, completed_at: null });
    await a.pool.query("UPDATE qa.quarantine_notifications SET available_at=clock_timestamp()");
    await delivery().drain();
    await delivery().drain();
    expect(send).toHaveBeenCalledTimes(2);
    expect(await store().release("public-site.home", await releaseEvidence())).toMatchObject({
      ok: true,
    });
    await record("four");
    await record("five");
    await record("six");
    await delivery().drain();
    expect(send).toHaveBeenCalledTimes(3);
  });
  it("continues due entry receipts when both transport and logger fail", async () => {
    for (const flow of ["first", "second"])
      for (let n = 0; n < 3; n++) await record(`${flow}-${n}`, "flaky", flow);
    send.mockRejectedValueOnce(new Error("synthetic transport detail"));
    const notifications = new PgResultNotifications(a, {
      projects: ["project"],
      transports: () => transports,
      presentation: async () => ({ publicOrigins: [], runs: {} }),
      onError: () => {
        throw new Error("synthetic logger detail");
      },
    });
    await expect(notifications.drain()).rejects.toThrow("QA result delivery failed");
    expect(send).toHaveBeenCalledTimes(2);
    expect(
      (
        await a.pool.query(
          "SELECT attempts,completed_at IS NOT NULL AS completed FROM qa.quarantine_notifications ORDER BY flow"
        )
      ).rows
    ).toEqual([
      { attempts: 1, completed: false },
      { attempts: 0, completed: true },
    ]);
  });
  it("reports safe retry and abandonment diagnostics and never attempts a sixth delivery", async () => {
    const flow = "https://example.test/private?token=synthetic-token";
    for (let n = 0; n < 3; n++) await record(`unsafe-${n}`, "flaky", flow);
    const logs: string[] = [];
    const notifications = new PgResultNotifications(a, {
      projects: ["project"],
      transports: () => transports,
      presentation: async () => ({ publicOrigins: [], runs: {} }),
      onError: (message) => logs.push(message),
    });
    send.mockRejectedValue(new Error("https://example.test/?token=synthetic-provider-token"));
    try {
      for (let attempt = 1; attempt <= 5; attempt++) {
        await a.pool.query("UPDATE qa.quarantine_notifications SET available_at=clock_timestamp()");
        await expect(notifications.drain()).rejects.toThrow("QA result delivery failed");
        expect(logs.at(-1)).toContain(`attempt=${attempt}`);
      }
      await notifications.drain();
      expect(send).toHaveBeenCalledTimes(5);
      expect(logs[0]).toMatch(
        /QA_QUARANTINE_DELIVERY_RETRY project=project flow=[a-f0-9]{64} generation=1 attempt=1 retryDelaySeconds=60/
      );
      expect(logs.at(-1)).toMatch(
        /QA_QUARANTINE_DELIVERY_ABANDONED project=project flow=[a-f0-9]{64} generation=1 attempt=5/
      );
      expect(logs.join("\n")).not.toMatch(/https:|synthetic|token=/);
      expect(
        (
          await a.pool.query(
            "SELECT attempts,abandoned_at IS NOT NULL AS abandoned FROM qa.quarantine_notifications"
          )
        ).rows
      ).toEqual([{ attempts: 5, abandoned: true }]);
    } finally {
      send.mockResolvedValue(undefined);
    }
  });
  it("audits denied and concurrent releases and accepts one current evidence group", async () => {
    const flow = "public-site.home";
    await record("first");
    const output: string[] = [];
    expect(
      await quarantineCommand(
        "release",
        flow,
        {},
        {
          store: store(),
          output: (line) => output.push(line),
        }
      )
    ).toBe(1);
    expect(output.join("\n")).toContain("unauthorized");
    expect(await store().get(flow)).toMatchObject({ status: "active", flakyStreak: 1 });
    await record("second");
    await record("third");
    const input = await releaseEvidence();
    await expect(store().release(flow, { ...input, generation: 2 })).resolves.toMatchObject({
      ok: false,
      reason: "generation-mismatch",
    });
    const reasonLimit = "測".repeat(499) + "🧪";
    await expect(
      store().release(flow, { ...input, reason: `  ${reasonLimit}x  ` })
    ).resolves.toEqual({
      ok: false,
      reason: "invalid-reason",
    });
    await expect(store().release(flow, { ...input, groupId: "missing" })).resolves.toMatchObject({
      ok: false,
      reason: "missing-trial-group",
    });
    await expect(
      store().release(flow, { ...input, revision: "b".repeat(64) })
    ).resolves.toMatchObject({
      ok: false,
      reason: "trial-conditions-mismatch",
    });
    await expect(
      store().release(flow, {
        ...input,
        policy: { ...input.policy, minimumPassedTrials: 1 },
      })
    ).resolves.toEqual({ ok: false, reason: "trial-policy-mismatch" });
    const outcomes = await Promise.all([
      store().release(flow, input),
      store(b).release(flow, input),
    ]);
    expect(outcomes.filter(({ ok }) => ok)).toHaveLength(1);
    expect(outcomes).toContainEqual({ ok: false, reason: "not-quarantined" });
    expect(await store().get(flow)).toMatchObject({
      status: "active",
      flakyStreak: 0,
      generation: 1,
    });
    expect(await store().quarantineHistory(flow)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "quarantine-entered",
          generation: 1,
          dbUser: expect.any(String),
          host: hostname(),
        }),
        expect.objectContaining({
          action: "quarantine-release",
          generation: 1,
          actor: "qa-operator",
          dbUser: expect.any(String),
          host: hostname(),
          reason: input.reason,
          decision: "released",
          evidence: { groupId: input.groupId },
          policy: input.policy,
          groupPolicy: expect.objectContaining({ minimumPassedTrials: 3 }),
        }),
        expect.objectContaining({ action: "quarantine-release", decision: "unauthorized" }),
        expect.objectContaining({ decision: "invalid-reason", reason: reasonLimit }),
        expect.objectContaining({
          decision: "trial-conditions-mismatch",
          conditions: expect.objectContaining({
            requested: expect.objectContaining({ caseId: input.caseId, revision: "b".repeat(64) }),
            entry: expect.objectContaining({ caseId: input.caseId, target: "local" }),
            group: expect.objectContaining({ revision: input.revision, target: "local" }),
            matches: expect.objectContaining({
              entryCaseId: true,
              requestedCaseId: true,
              revision: false,
              target: true,
            }),
          }),
        }),
        expect.objectContaining({
          decision: "trial-policy-mismatch",
          policy: { ...input.policy, minimumPassedTrials: 1 },
          groupPolicy: expect.objectContaining({ minimumPassedTrials: 3 }),
        }),
      ])
    );
    await expect(a.pool.query("UPDATE qa.trial_groups SET document='{}'")).rejects.toThrow(
      "append-only"
    );
  });
  it("uses the database clock for entry, release and audit under client clock skew", async () => {
    const flow = "public-site.home";
    const before = await postgresNow(a.pool);
    const clock = vi.spyOn(Date, "now").mockReturnValue(before + 31 * 24 * 3600_000);
    try {
      await record("one");
      await record("two");
      await record("three");
      const evidence = await releaseEvidence();
      await expect(store().release(flow, evidence)).resolves.toMatchObject({ ok: true });
    } finally {
      clock.mockRestore();
    }
    const after = await postgresNow(a.pool);
    const receipts = (await store().quarantineHistory(flow)) as { at: number }[];
    expect(receipts).toHaveLength(2);
    for (const { at } of receipts) {
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(after);
    }
  });
  it("denies old trial evidence even when the quarantine is overdue", async () => {
    const flow = "public-site.home";
    const evidenceAt = (await postgresNow(a.pool)) - 31 * 24 * 3600_000;
    await seedQuarantine(flow, evidenceAt - 1000);
    const evidence = await releaseEvidence(flow, evidenceAt);
    await expect(store().release(flow, evidence)).resolves.toEqual({
      ok: false,
      reason: "trial-incomplete-or-expired",
    });
    expect(await store().get(flow)).toMatchObject({ status: "quarantined", generation: 1 });
    expect((await store().quarantineHistory(flow)).at(-1)).toMatchObject({
      overdue: true,
      decision: "trial-incomplete-or-expired",
    });
  });
  it.each(["pr-label", "new-flow"] as const)(
    "keeps active failures blocking and quarantined-only %s results silent",
    async (source) => {
      await seedQuarantine("public-site.home", (await postgresNow(a.pool)) - 31 * 24 * 3600_000);
      await record("three");
      await a.pool.query(
        "INSERT INTO qa.batches(project_id,id,trigger) VALUES('project','mixed','staging'),('project','silent','pr-label')"
      );
      await a.pool.query(`INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES
      ('project','three','mixed','public-site.home',0,'failed'),
      ('project','active','mixed','checkout',1,'failed'),
      ('project','silent','silent','public-site.home',2,'failed')`);
      await store().record({
        flow: "checkout",
        executionId: "active",
        verdict: "failed",
        category: "product-bug",
      });
      await store().record({
        flow: "public-site.home",
        executionId: "silent",
        verdict: "failed",
        category: "agent",
      });
      await a.pool.query(
        "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) SELECT project_id,id,id,'done',clock_timestamp() FROM qa.runs"
      );
      const context = {
        target: "staging" as const,
        commit: "a".repeat(40),
        repository: "example/product",
      };
      await delivery().enqueue("project", "mixed", { ...context, source: "staging" });
      await delivery().enqueue("project", "silent", {
        ...context,
        source,
        pullRequest: 12,
      });
      await delivery().drain();
      expect(status).toHaveBeenCalledTimes(1);
      expect(status.mock.calls[0]?.[0]).toMatchObject({
        state: "failure",
        description: expect.stringContaining("1 quarantined, 1 overdue"),
      });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0].content).toContain("1 blocking flow, 1 failed");
      expect(send.mock.calls[0]?.[0].content).toContain("1 quarantined");
      expect(transports.github.createComment).not.toHaveBeenCalled();
      expect(
        (await a.pool.query("SELECT 1 FROM qa.result_notifications WHERE completed_at IS NULL"))
          .rowCount
      ).toBe(0);
      if (source === "new-flow") {
        expect(
          (
            await a.pool.query(
              "SELECT outcome FROM qa.result_notification_flows WHERE batch_id='silent'"
            )
          ).rows
        ).toEqual([{ outcome: "superseded" }]);
        await delivery().drain();
        expect(transports.github.createComment).not.toHaveBeenCalled();
      }
    }
  );
  it("suppresses an older pending new-flow result after silent quarantine completion without suppressing other flows", async () => {
    await record("old-home");
    await store().record({
      flow: "checkout",
      executionId: "old-checkout",
      verdict: "passed",
      category: null,
    });
    await a.pool.query(`INSERT INTO qa.batches(project_id,id,trigger,created_at) VALUES
      ('project','old','new-flow',clock_timestamp()-interval '1 hour'),
      ('project','new','new-flow',clock_timestamp())`);
    await a.pool.query(`INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES
      ('project','old-home','old','public-site.home',0,'passed'),
      ('project','old-checkout','old','checkout',0,'passed'),
      ('project','new-home','new','public-site.home',1,'passed')`);
    await a.pool.query(
      "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) SELECT project_id,id,id,'done',clock_timestamp() FROM qa.runs"
    );
    const context = {
      source: "new-flow" as const,
      target: "staging" as const,
      commit: "a".repeat(40),
      repository: "example/product",
      pullRequest: 12,
    };
    vi.mocked(transports.github.createComment)
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockRejectedValueOnce(new Error("temporary failure"));
    await delivery().enqueue("project", "old", context);
    await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
    await record("second-home");
    await record("new-home");
    await delivery().enqueue("project", "new", context);
    await delivery().drain();
    vi.clearAllMocks();
    await a.pool.query(
      "UPDATE qa.result_notification_flows SET available_at=clock_timestamp() WHERE batch_id='old'"
    );
    await a.pool.query(
      "UPDATE qa.result_notifications SET available_at=clock_timestamp() WHERE batch_id='old'"
    );
    await delivery().drain();
    expect(transports.github.createComment).toHaveBeenCalledTimes(1);
    expect(
      (
        await a.pool.query(
          "SELECT batch_id,flow,outcome FROM qa.result_notification_flows ORDER BY batch_id,flow"
        )
      ).rows
    ).toEqual([
      { batch_id: "new", flow: "public-site.home", outcome: "superseded" },
      { batch_id: "old", flow: "checkout", outcome: "delivered" },
      { batch_id: "old", flow: "public-site.home", outcome: "superseded" },
    ]);
    expect(
      (await a.pool.query("SELECT 1 FROM qa.result_notifications WHERE completed_at IS NULL"))
        .rowCount
    ).toBe(0);
  });
  it.each([
    ["checkout.v2", "QA Team", "run_12345678-1234-1234-1234-123456789abc"],
    ["Checkout_V2 smoke-3", "QA_Team 42", "12345678-1234-1234-1234-123456789abc"],
    ["_Checkout", "QA Team", "run_12345678-1234-1234-1234-123456789ABC"],
    ["QA-AKIA-tools", "ASIA Pacific", "run_12345678-1234-1234-1234-123456789abc"],
    ["docs.example.test", "www-example.test", "run_12345678-1234-1234-1234-123456789abc"],
    [
      "QAAKIA0123456789ABCDEF",
      "AKIA0123456789ABCDEFprod",
      "run_12345678-1234-1234-1234-123456789abc",
    ],
    ["AKIA0123 456789ABCDEF", "QA Team", "run_12345678-1234-1234-1234-123456789abc"],
  ])(
    "preserves ordinary entry labels and supported run IDs (%s, %s)",
    async (flow, owner, runId) => {
      for (const executionId of ["first", "second", runId])
        await store().record({ flow, owner, executionId, verdict: "passed", category: "flaky" });
      await delivery().drain();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0]).toMatchObject({
        content: expect.stringContaining(`QA flow quarantined: ${flow}\nOwner: ${owner}\n`),
        allowedMentions: { parse: [] },
      });
      expect(send.mock.calls[0]![0].content).toContain(`Run: ${runId}\n`);
    }
  );
  it.each(
    [
      "AKIA0123456789ABCDEF",
      "ASIA0123456789ABCDEF",
      "www.example.test",
      ...[" ", "-", "_", "."].flatMap((separator) => [
        `QA${separator}AKIA0123456789ABCDEF`,
        `QA${separator}ASIA0123456789ABCDEF`,
        `QA${separator}www.example.test`,
        `AKIA0123456789ABCDEF${separator}QA`,
        `ASIA0123456789ABCDEF${separator}QA`,
        `QA${separator}www.example.test${separator}team`,
      ]),
    ].flatMap((value) => [
      { flow: value, owner: "QA Team", safeFlow: "flow", safeOwner: "QA Team" },
      { flow: "checkout.v2", owner: value, safeFlow: "checkout.v2", safeOwner: "owner" },
    ])
  )(
    "filters embedded AWS keys and www addresses in entry labels ($flow, $owner)",
    async ({ flow, owner, safeFlow, safeOwner }) => {
      const runId = "run_12345678-1234-1234-1234-123456789abc";
      for (const executionId of ["first", "second", runId])
        await store().record({ flow, owner, executionId, verdict: "passed", category: "flaky" });
      await delivery().drain();
      await delivery().drain();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]![0]).toMatchObject({
        content: expect.stringContaining(`QA flow quarantined: ${safeFlow}\nOwner: ${safeOwner}\n`),
        allowedMentions: { parse: [] },
      });
      expect(send.mock.calls[0]![0].content).toContain(`Run: ${runId}\n`);
      expect(await store().get(flow)).toMatchObject({ flow, owner });
    }
  );
  it.each([
    ["https://example.test/private?token=synthetic-review-only", "qa-owner"],
    ["smoke", "https://example.test/private?token=synthetic-review-only"],
    ["smoke", "Bearer synthetic-review-only"],
    ["smoke", "sk-synthetic-secret"],
    ["smoke", "ghp_syntheticReviewOnly012345678901234567890"],
    ["sk-syntheticReviewOnly012345678901234567890", "sk-syntheticReviewOnly012345678901234567890"],
    ["smoke", "@everyone\n<@12345>"],
    ["smoke", "TOKEN synthetic-review-only"],
    ["token_synthetic-review-only", "QA Team"],
    ["smoke", "XOXB-synthetic-review-only"],
    ["smoke", "AKIA0123456789ABCDEF"],
    ["smoke", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.signature"],
    ["checkout?token=synthetic-review-only", "QA Team"],
    ["smoke", "www.example.test"],
    ["smoke", "QA @here"],
    ["smoke", "<@12345>"],
    ["smoke", "0123456789abcdef0123456789abcdef"],
    ["smoke", "github_pat_synthetic-review-only"],
  ])("keeps private flow/owner metadata out of entry notices (%s, %s)", async (flow, owner) => {
    for (let n = 0; n < 3; n++)
      await store().record({
        flow,
        owner,
        executionId: `private-${n}`,
        verdict: "passed",
        category: "flaky",
      });
    await delivery().drain();
    expect(send).toHaveBeenCalledTimes(1);
    const message = send.mock.calls[0]![0];
    expect(message.allowedMentions).toEqual({ parse: [] });
    expect(message.content).not.toMatch(
      /https?:|example\.test|synthetic|token=|Bearer|ghp_|sk-|@everyone|@here|<@|AKIA|eyJ|0123456789abcdef/
    );
    expect(await store().get(flow)).toMatchObject({ flow, owner });
  });
  it.each([
    "https://example.test/?token=synthetic-review-only",
    "run_ghp_synthetic-review-only",
    "<@12345>",
  ])("uses a fixed run label for unsafe entry run IDs (%s)", async (executionId) => {
    await record("first");
    await record("second");
    await record("third");
    await a.pool.query("UPDATE qa.quarantine_notifications SET run_id=$1", [executionId]);
    await delivery().drain();
    expect(send.mock.calls[0]![0].content).toContain("Run: run\n");
    expect(send.mock.calls[0]![0].content).not.toContain(executionId);
  });
  it("persists the latest repeat across restarts and shows it during quarantine listing", async () => {
    await record("one");
    await record("two");
    await record("three");
    const latest = {
      startedAt: 2,
      finishedAt: 3,
      target: "local",
      requested: 2,
      runs: [
        { runId: "repeat-one", verdict: "passed" as const, category: null },
        { runId: "repeat-two", verdict: "failed" as const, category: "agent" as const },
      ],
    };
    await store().saveRepeat("public-site.home", latest);
    await store(b).saveRepeat("public-site.home", { ...latest, startedAt: 1 });
    const lines: string[] = [];
    await quarantineCommand(
      "list",
      undefined,
      {},
      { store: store(b), output: (line) => lines.push(line) }
    );
    expect(lines.join("\n")).toContain("1/2 passed (50.0%)");
    expect(lines.join("\n")).toContain("repeat-two · failed · agent");
    expect(await store().get("public-site.home")).toMatchObject({
      status: "quarantined",
      flakyStreak: 3,
      latestRepeat: latest,
    });
  });
});

describe("persistent flow lifecycle", () => {
  const revision = "a".repeat(64);
  const changed = "b".repeat(64);
  const lifecycle = (project = "project") => new PgFlowStatus(a, project);
  const run = (
    executionId: string,
    verdict: "passed" | "failed" | "canceled" | "error" = "passed"
  ) =>
    lifecycle().record({
      flow: "checkout",
      executionId,
      verdict,
      category: verdict === "failed" ? "flaky" : null,
      revision,
    });
  beforeEach(async () => {
    await a.pool.query(
      "TRUNCATE qa.audit_decisions,qa.trial_groups,qa.flow_statuses,qa.flow_results,qa.quarantine_notifications CASCADE"
    );
  });
  it("starts an unrecorded flow as a draft and moves it to review after its first run", async () => {
    expect(await lifecycle().get("checkout")).toBeUndefined();
    expect(await run("canceled", "canceled")).toEqual({ quarantined: false, status: "draft" });
    expect(await lifecycle().get("checkout")).toMatchObject({ status: "draft", firstRun: null });
    expect(await run("first", "failed")).toEqual({ quarantined: false, status: "review" });
    expect(await lifecycle().get("checkout")).toMatchObject({
      status: "review",
      flakyStreak: 0,
      firstRun: { runId: "first", revision, at: expect.any(Number) },
    });
    await run("second");
    expect((await lifecycle().get("checkout"))?.firstRun?.runId).toBe("second");
    expect((await a.pool.query("SELECT * FROM qa.quarantine_notifications")).rowCount).toBe(0);
  });
  it("keeps a draft for error runs and runs without a flow revision, such as cloud workers", async () => {
    await lifecycle().record({
      flow: "checkout",
      executionId: "worker",
      verdict: "failed",
      category: "flaky",
    });
    expect(await run("env", "error")).toEqual({ quarantined: false, status: "draft" });
    expect(await lifecycle().get("checkout")).toMatchObject({
      status: "draft",
      flakyStreak: 0,
      firstRun: null,
    });
    await run("first");
    await run("later-error", "error");
    expect(await lifecycle().get("checkout")).toMatchObject({
      status: "review",
      firstRun: { runId: "first" },
    });
  });
  it("never quarantines a draft or review flow, and keeps quarantine transitions for active flows", async () => {
    const flaky = (flow: string, executionId: string, revision?: string) =>
      lifecycle().record({
        flow,
        executionId,
        verdict: "passed",
        category: "flaky",
        quarantine: { target: "local" },
        ...(revision && { revision }),
      });
    for (let n = 0; n < 3; n++) await flaky("draft-only", `worker-${n}`);
    for (let n = 0; n < 3; n++) await flaky("reviewed", `manual-${n}`, revision);
    expect(await lifecycle().get("draft-only")).toMatchObject({ status: "draft", flakyStreak: 0 });
    expect(await lifecycle().get("reviewed")).toMatchObject({ status: "review", flakyStreak: 0 });
    expect((await a.pool.query("SELECT * FROM qa.quarantine_notifications")).rowCount).toBe(0);
    await lifecycle().baseline(["adopted"], "baseline");
    for (let n = 0; n < 3; n++) await flaky("adopted", `active-${n}`, revision);
    expect(await lifecycle().get("adopted")).toMatchObject({
      status: "quarantined",
      flakyStreak: 3,
    });
    expect((await a.pool.query("SELECT * FROM qa.quarantine_notifications")).rowCount).toBe(1);
    expect(await flaky("adopted", "still-quarantined", revision)).toEqual({
      quarantined: true,
      status: "quarantined",
    });
    expect(await lifecycle().release("adopted", await releaseEvidence("adopted"))).toMatchObject({
      ok: true,
      status: { status: "active", flakyStreak: 0 },
    });
    await lifecycle().saveRepeat("repeat-only", {
      startedAt: 1,
      finishedAt: 2,
      target: "local",
      requested: 1,
      runs: [],
    });
    expect(await lifecycle().get("repeat-only")).toMatchObject({ status: "draft" });
  });
  it("accepts a reviewed flow, after which quarantine counting applies", async () => {
    await run("first");
    const accepted = await lifecycle().accept("checkout", { revision, by: "reviewer" });
    expect(accepted).toMatchObject({
      ok: true,
      status: { status: "active", acceptedBy: "reviewer", acceptedAt: expect.any(Number) },
    });
    for (const id of ["f1", "f2", "f3"]) await run(id, "failed");
    expect(await lifecycle().get("checkout")).toMatchObject({ status: "quarantined" });
  });
  it("returns a reviewed flow to draft when its definition changed since the first run", async () => {
    await run("first");
    expect(await lifecycle().accept("checkout", { revision: changed, by: "reviewer" })).toEqual({
      ok: false,
      reason: "changed",
    });
    expect(await lifecycle().get("checkout")).toMatchObject({ status: "draft", acceptedAt: null });
    await lifecycle().record({
      flow: "checkout",
      executionId: "rerun",
      verdict: "passed",
      category: null,
      revision: changed,
    });
    expect(
      await lifecycle().accept("checkout", { revision: changed, by: "reviewer" })
    ).toMatchObject({ ok: true });
  });
  it("refuses to accept a draft, an active flow or a retired flow", async () => {
    expect(await lifecycle().accept("checkout", { revision, by: "reviewer" })).toEqual({
      ok: false,
      reason: "draft",
    });
    await lifecycle().baseline(["checkout"], "baseline");
    expect(await lifecycle().accept("checkout", { revision, by: "reviewer" })).toEqual({
      ok: false,
      reason: "active",
    });
    await lifecycle().retire("checkout");
    expect(await lifecycle().accept("checkout", { revision, by: "reviewer" })).toEqual({
      ok: false,
      reason: "retired",
    });
  });
  it("retires active and quarantined flows only, and a retired flow stays retired", async () => {
    expect(await lifecycle().retire("checkout")).toEqual({ ok: false, reason: "draft" });
    await run("first");
    expect(await lifecycle().retire("checkout")).toEqual({ ok: false, reason: "review" });
    await lifecycle().baseline(["home"], "baseline");
    await a.pool.query("UPDATE qa.flow_statuses SET status='quarantined' WHERE flow='home'");
    expect(await lifecycle().retire("home")).toMatchObject({
      ok: true,
      status: { status: "retired", retiredAt: expect.any(Number) },
    });
    expect(
      await lifecycle().record({
        flow: "home",
        executionId: "late",
        verdict: "failed",
        category: "flaky",
      })
    ).toEqual({ quarantined: false, status: "retired" });
    expect(await lifecycle().retire("home")).toEqual({ ok: false, reason: "retired" });
  });
  it("baselines flows without a record or still in draft and reads states in bulk per project", async () => {
    await run("first");
    await lifecycle().record({
      flow: "canceled",
      executionId: "canceled-first",
      verdict: "canceled",
      category: null,
      revision,
    });
    expect(
      await lifecycle().baseline(["home", "checkout", "home", "canceled"], "baseline")
    ).toEqual(["canceled", "home"]);
    expect(await lifecycle().get("canceled")).toMatchObject({
      status: "active",
      acceptedBy: "baseline",
    });
    expect(await lifecycle().baseline(["home"], "baseline")).toEqual([]);
    const states = await lifecycle().states(["home", "checkout", "missing"]);
    expect([...states.keys()].sort()).toEqual(["checkout", "home"]);
    expect(states.get("home")).toMatchObject({ status: "active", acceptedBy: "baseline" });
    expect(states.get("checkout")).toMatchObject({ status: "review" });
    expect((await lifecycle("other").states(["home"])).size).toBe(0);
  });
  it("treats a renamed key as a new draft", async () => {
    await lifecycle().baseline(["checkout"], "baseline");
    expect(await lifecycle().get("checkout.v2")).toBeUndefined();
    await lifecycle().record({
      flow: "checkout.v2",
      executionId: "renamed",
      verdict: "passed",
      category: null,
      revision,
    });
    expect(await lifecycle().get("checkout.v2")).toMatchObject({ status: "review" });
  });
  it("joins suite runs only after a person accepts the first run of a new flow", async () => {
    const root = await mkdtemp(join(tmpdir(), "qa-lifecycle-run-"));
    try {
      await writeFile(
        join(root, "config.yaml"),
        JSON.stringify({
          projectId: "project",
          targets: { local: { url: "http://localhost:3000", allow: ["localhost"] } },
        })
      );
      const flowFile = (key: string) =>
        JSON.stringify({
          key,
          tier: "T1",
          name: key,
          story: "Read",
          record: [],
          actors: { visitor: { views: ["web"] } },
          views: { web: { surface: "web" } },
          steps: [{ do: "Read", expect: [{ "web.visible": { text: "Hello" } }] }],
        });
      await writeFile(join(root, "existing.flow.yaml"), flowFile("existing"));
      await writeFile(
        join(root, "new.flow.yaml"),
        flowFile("new").replace('"tier":"T1"', '"tier":"T1","tags":["fresh"]')
      );
      await lifecycle().baseline(["existing"], "baseline");
      const runs = new MemoryRunStore();
      const execute = async (path: string, tag?: string) => {
        const lines: string[] = [];
        const code = await runCommand(
          path,
          { root, tag },
          {
            flowStatus: lifecycle(),
            lifecycle: lifecycle(),
            runStore: runs,
            executor: new FakeExecutor(),
            runtime: new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]),
            connectStage: () => new FakeStage(undefined, [{ passed: true, evidence: {} }]),
            output: (line) => lines.push(line),
          }
        );
        return { code, lines: lines.join("\n") };
      };
      await expect(execute(root, "fresh")).rejects.toThrow(
        "1 flow(s) outside drafts/ have no lifecycle record"
      );
      const suite = await execute(root);
      expect(suite.code).toBe(0);
      expect(suite.lines).toContain("Skipped 1 flow(s) by lifecycle: 1 draft");
      expect(suite.lines).toMatch(/1 flow\(s\)/);
      expect(suite.lines).not.toContain("  new ·");
      const first = await execute(join(root, "new.flow.yaml"));
      expect(first.code).toBe(0);
      expect(first.lines).toContain("new · draft · this manual run becomes its first run");
      const recorded = await lifecycle().get("new");
      expect(recorded).toMatchObject({
        status: "review",
        firstRun: { revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
      expect((await execute(root)).lines).toContain("1 review");
      const output: string[] = [];
      expect(
        await lifecycleCommand(
          "accept",
          "new",
          { root, by: "reviewer" },
          {
            store: lifecycle(),
            output: (line) => output.push(line),
            interactive: true,
            confirm: async () => true,
          }
        )
      ).toBe(0);
      expect(output[0]).toContain(`first run ${recorded!.firstRun!.runId}`);
      const after = await execute(root);
      expect(after.lines).not.toContain("Skipped");
      expect(after.lines).toContain("2 flow(s)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
