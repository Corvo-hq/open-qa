import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { FlowStatusStore, LeasePool, RepeatResult } from "@corvo/qa-engine";
import { FakeExecutor, FakeStage, MemoryRunStore, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { runCommand } from "./run-command";
import { createCli } from "./cli-program";
import { exportCommand } from "./export-command";
import { FileTrialAudit } from "./adapters/file-trial-audit";
import { summarizeTrial } from "./trial-audit";

it.each([
  { quarantined: false, repeat: 3, cancelAt: 0 },
  { quarantined: true, repeat: 3, cancelAt: 0 },
  ...[false, true].flatMap((quarantined) => [
    { quarantined, repeat: 1, cancelAt: 1 },
    { quarantined, repeat: 3, cancelAt: 3 },
    { quarantined, repeat: 3, cancelAt: 1 },
  ]),
])(
  "repeats with fresh stages/leases and preserves cancellation ($quarantined, $repeat, $cancelAt)",
  async ({ quarantined, repeat, cancelAt }) => {
    const root = await mkdtemp(join(tmpdir(), "qa-repeat-"));
    try {
      await writeFile(
        join(root, "config.yaml"),
        JSON.stringify({
          projectId: "project",
          targets: { local: { url: "http://localhost:3000", allow: ["localhost"] } },
        })
      );
      await writeFile(
        join(root, "smoke.flow.yaml"),
        JSON.stringify({
          key: "smoke",
          lease: "test-account",
          tier: "T1",
          name: "Smoke",
          story: "Read page",
          record: [],
          actors: { visitor: { views: ["web"] } },
          views: { web: { surface: "web" } },
          steps: [{ do: "Read page", expect: [{ "web.visible": { text: "Hello" } }] }],
        })
      );
      const controller = new AbortController();
      const executor = new FakeExecutor();
      const runStore = new MemoryRunStore();
      const acquired: string[] = [];
      const released: string[] = [];
      const leases: LeasePool = {
        acquire: async (spec) => {
          acquired.push(spec.runId);
          return {
            id: `lease-${acquired.length}`,
            runId: spec.runId,
            actor: spec.actor,
            resources: {},
          };
        },
        release: async (lease) => {
          released.push(lease.id);
        },
      };
      let latestRepeat: RepeatResult | undefined;
      const flowStatus: FlowStatusStore = {
        get: async () => ({
          flow: "smoke",
          status: quarantined ? "quarantined" : "active",
          flakyStreak: 0,
          owner: "owner",
          latestRepeat: null,
          firstRun: null,
          acceptedAt: null,
          acceptedBy: null,
          retiredAt: null,
        }),
        list: async () => [],
        record: vi.fn(async () => ({ quarantined })),
        saveRepeat: async (_, result) => {
          latestRepeat = result;
        },
      };
      let attempt = 0;
      const lines: string[] = [];
      const code = await runCommand(
        root,
        { root, repeat, retries: 0 },
        {
          executor,
          signal: controller.signal,
          runStore,
          leases,
          flowStatus,
          runtime: new ScriptedRuntime(
            Array.from({ length: repeat }, () => [
              { kind: "turn_end" as const, reason: "done" as const },
            ])
          ),
          connectStage: () => {
            const stage = new FakeStage(undefined, [{ passed: ++attempt !== 2, evidence: {} }]);
            if (attempt === cancelAt)
              vi.spyOn(stage, "expect").mockImplementation(async () => {
                controller.abort();
                throw controller.signal.reason;
              });
            return stage;
          },
          output: (line) => lines.push(line),
        }
      );
      expect(code).toBe(cancelAt ? 1 : quarantined ? 0 : 1);
      const completed = cancelAt || repeat;
      expect(executor.handles).toHaveLength(completed);
      expect(executor.handles.every((handle) => handle.disposed)).toBe(true);
      expect(new Set(executor.provisions.map((spec) => spec.runId)).size).toBe(completed);
      expect(new Set(acquired).size).toBe(completed);
      expect(new Set(released).size).toBe(completed);
      const persisted = new FileTrialAudit(root, "project");
      const [group] = await persisted.list();
      const summary = summarizeTrial((await persisted.get(group!.groupId))!);
      expect(summary.group.planned).toBe(repeat);
      expect(summary.counts).toMatchObject({
        canceled: cancelAt ? 1 : 0,
        notRun: repeat - completed,
      });
      if (cancelAt) {
        expect(latestRepeat?.requested).toBe(repeat);
        expect(latestRepeat?.runs).toHaveLength(completed);
        expect(latestRepeat?.runs.at(-1)?.verdict).toBe("canceled");
        expect(
          (await runStore.listRuns(10)).some((run) => run.result?.verdict === "canceled")
        ).toBe(true);
        expect(lines.join("\n")).toContain(`${completed - 1}/${repeat} completed · 1 canceled`);
        expect(lines.join("\n")).toContain(
          cancelAt === 3 ? "1/2 passed (50.0%)" : "0/0 passed (0.0%)"
        );
        return;
      }
      expect((await runStore.listRuns(10)).map((row) => row.result?.verdict).sort()).toEqual([
        "failed",
        "passed",
        "passed",
      ]);
      expect(latestRepeat?.runs.map((run) => run.verdict)).toEqual(["passed", "failed", "passed"]);
      expect(lines.join("\n")).toContain("2/3 passed (66.7%)");
      expect(flowStatus.record).toHaveBeenCalledTimes(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each([0, -1, 1.5, 101, NaN, Infinity])(
  "rejects invalid repeat counts before allocating a stage (%s)",
  async (repeat) => {
    await expect(runCommand("missing", { repeat })).rejects.toThrow("--repeat must be an integer");
  }
);
it("parses --repeat and rejects remote repeat instead of silently queuing one run", async () => {
  const run = vi.fn(async () => 0);
  const remoteRun = vi.fn(async () => 0);
  const previous = process.exitCode;
  try {
    await createCli({ run }).parseAsync(["node", "qa", "run", "smoke", "--repeat", "5"]);
    expect(run).toHaveBeenCalledWith("smoke", expect.objectContaining({ repeat: 5 }));
    await expect(
      createCli({ remoteRun }).parseAsync([
        "node",
        "qa",
        "run",
        "smoke",
        "--remote",
        "--repeat",
        "5",
      ])
    ).rejects.toThrow("--repeat requires local execution");
    expect(remoteRun).not.toHaveBeenCalled();
  } finally {
    process.exitCode = previous;
  }
});

it("exports one execution per trial with its retry and preserves both repeat invocations", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-repeat-export-"));
  const printed = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await writeFile(
      join(root, "config.yaml"),
      JSON.stringify({
        projectId: "project",
        targets: { local: { url: "http://localhost:3000", allow: ["localhost"] } },
      })
    );
    await writeFile(
      join(root, "smoke.flow.yaml"),
      JSON.stringify({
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
    let attempt = 0;
    const run = () =>
      runCommand(
        root,
        { root, repeat: 2, retries: 1 },
        {
          executor: new FakeExecutor(),
          runtime: new ScriptedRuntime(
            Array.from({ length: 3 }, () => [{ kind: "turn_end", reason: "done" }])
          ),
          connectStage: () => new FakeStage(undefined, [{ passed: ++attempt !== 1, evidence: {} }]),
          output: () => {},
        }
      );
    expect(await run()).toBe(0);
    expect(await run()).toBe(0);
    const store = new FileTrialAudit(root, "project");
    const groups = await store.list();
    expect(groups).toHaveLength(2);
    const summaries = await Promise.all(
      groups.map(async (group) => summarizeTrial((await store.get(group.groupId))!))
    );
    const recovered = summaries.find(({ first }) => first.passed === 1)!;
    expect(recovered.final).toMatchObject({ passed: 2, n: 2 });
    expect(await exportCommand(recovered.group.batchId, { root, batch: true })).toBe(0);
    const ctrf: unknown = JSON.parse(String(printed.mock.calls.at(-1)?.[0]));
    expect(ctrf).toMatchObject({
      specVersion: "0.3.0",
      extra: {
        openQa: {
          schemaVersion: 2,
          trials: [
            expect.objectContaining({
              group: expect.objectContaining({ groupId: recovered.group.groupId }),
            }),
          ],
        },
      },
      results: {
        summary: { tests: 2 },
        tests: expect.arrayContaining([
          expect.objectContaining({
            retries: 1,
            retryAttempts: [expect.objectContaining({ status: "failed" })],
          }),
        ]),
      },
    });
  } finally {
    printed.mockRestore();
    await rm(root, { force: true, recursive: true });
  }
});
