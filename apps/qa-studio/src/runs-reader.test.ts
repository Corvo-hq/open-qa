import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FileStudioAdapter } from "./file-adapter";
import { parseRunsQuery } from "./runs-query";

const roots: string[] = [];
const context = { principal: "local-owner", projectId: "demo" } as const;
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
it("keeps the first page date boundary when loading later pages", async () => {
  const now = 1800000000000;
  const since = now - 86400000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { adapter, record } = await fixture();
  for (let i = 0; i < 21; i++) await record(`run-${i}`, since + i * 1000, "passed");
  const query = parseRunsQuery(new URLSearchParams("date=1d"));
  const first = await adapter.runs(context, query);
  expect(first).toMatchObject({ kind: "success", data: { since } });
  if (first.kind !== "success") throw new Error("Expected first page");
  clock.mockReturnValue(now + 2000);
  const next = await adapter.runs(
    context,
    parseRunsQuery(
      new URLSearchParams({
        date: "1d",
        cursor: first.data.nextCursor!,
        since: String(first.data.since),
      })
    )
  );
  expect(next).toMatchObject({ data: { since, nextCursor: null, rows: [{ id: "run-0" }] } });
  expect(await adapter.runs(context, query)).toMatchObject({ data: { since: since + 2000 } });
});
it("logs one safe server diagnostic without raw config or error content", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { root, adapter } = await fixture();
  await writeFile(path.join(root, "config.yaml"), "projectId: [PRIVATE_SENTINEL\n");
  const result = await adapter.runs(context, parseRunsQuery(new URLSearchParams()));
  expect(result).toMatchObject({ kind: "error", code: "unavailable" });
  expect(log).toHaveBeenCalledExactlyOnceWith(
    "[qa-studio] Runs read failed: project (invalid-config)"
  );
  expect(JSON.stringify(result)).not.toContain("PRIVATE_SENTINEL");
});
async function fixture() {
  const root = await mkdtemp(path.join(process.cwd(), ".fixture-runs-"));
  roots.push(root);
  await writeFile(path.join(root, "config.yaml"), "projectId: demo\n");
  async function record(id: string, startedAt: number, verdict?: string) {
    const dir = path.join(root, "runs", id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "run.json"),
      JSON.stringify({
        run: {
          id,
          flow: id.startsWith("sign") ? "Sign in" : "Settings",
          startedAt,
          metadata: { token: "PRIVATE_SENTINEL" },
        },
        eventIndex: { bytes: 0, count: 0, lastSeq: 0, lastT: 0 },
        ...(verdict && {
          result: { verdict, finishedAt: startedAt + 4000, reason: "PRIVATE_SENTINEL" },
        }),
      })
    );
    // Empty committed prefixes need no event-log read; browsing never opens recordings.
    await symlink("/unavailable", path.join(dir, "events.ndjson"));
  }
  return { root, record, adapter: new FileStudioAdapter(root, "demo") };
}
it("filters before pagination, keeps stable tie cursors and leaves missing data null", async () => {
  const { adapter, record } = await fixture();
  for (let i = 0; i < 23; i++) await record(`sign-${String(i).padStart(2, "0")}`, 100, "failed");
  await record("settings", 200, "passed");
  expect(
    await adapter.runs(context, parseRunsQuery(new URLSearchParams("flow=Settings&result=passed")))
  ).toMatchObject({ data: { rows: [{ id: "settings" }] } });
  expect(
    await adapter.runs(context, parseRunsQuery(new URLSearchParams("target=absent")))
  ).toMatchObject({ data: { rows: [] } });
  expect(await adapter.runs(context, parseRunsQuery(new URLSearchParams("date=1d")))).toMatchObject(
    { data: { rows: [] } }
  );
  const query = parseRunsQuery(new URLSearchParams("q=sign&result=failed"));
  const first = await adapter.runs(context, query);
  expect(first.kind).toBe("success");
  if (first.kind !== "success") return;
  expect(first.data.rows).toHaveLength(20);
  expect(first.data.rows[0]).toMatchObject({
    id: "sign-00",
    duration: 4000,
    usage: null,
    target: null,
    status: { word: "Failed" },
  });
  const next = await adapter.runs(context, { ...query, cursor: first.data.nextCursor! });
  expect(next).toMatchObject({
    kind: "success",
    data: { nextCursor: null, rows: [{ id: "sign-20" }, { id: "sign-21" }, { id: "sign-22" }] },
  });
  expect(JSON.stringify(first)).not.toContain("PRIVATE_SENTINEL");
  await record("missing", 300);
  expect(
    await adapter.runs(context, parseRunsQuery(new URLSearchParams("result=incomplete")))
  ).toMatchObject({ data: { rows: [{ duration: null, status: { word: "Incomplete" } }] } });
});
it("rejects forged scope and reports corrupt entries or source failure separately from empty", async () => {
  const { root, adapter, record } = await fixture();
  const query = parseRunsQuery(new URLSearchParams());
  await expect(adapter.runs({ ...context, projectId: "other" }, query)).rejects.toThrow();
  await expect(
    adapter.runs({ ...context, principal: "forged" as "local-owner" }, query)
  ).rejects.toThrow();
  expect(await adapter.runs(context, query)).toMatchObject({ data: { rows: [], skipped: 0 } });
  await record("bad", 100);
  await writeFile(path.join(root, "runs/bad/run.json"), "{broken PRIVATE_SENTINEL");
  expect(await adapter.runs(context, query)).toMatchObject({
    completeness: "partial",
    data: { skipped: 1 },
  });
  await writeFile(path.join(root, "config.yaml"), "projectId: other\n");
  expect(await adapter.runs(context, query)).toMatchObject({ kind: "error" });
});

it("uses project time zone for older runs and marks invalid zone fallback explicitly", async () => {
  const { root, adapter, record } = await fixture();
  await record("older", 100, "passed");
  const query = parseRunsQuery(new URLSearchParams());
  await writeFile(path.join(root, "config.yaml"), "projectId: demo\ntimeZone: Asia/Taipei\n");
  expect(await adapter.runs(context, query)).toMatchObject({
    data: { timeZone: "Asia/Taipei", timeZoneFallback: false, rows: [{ timeZone: "Asia/Taipei" }] },
  });
  await writeFile(path.join(root, "config.yaml"), "projectId: demo\ntimeZone: invalid-zone\n");
  expect(await adapter.runs(context, query)).toMatchObject({
    data: { timeZone: "UTC", timeZoneFallback: true, rows: [{ timeZone: "UTC" }] },
  });
});

it.each(["passed", "failed"])(
  "hydrates committed usage and marks only passed heals: %s",
  async (outcome) => {
    const { root, adapter, record } = await fixture();
    await record("heal", 100, "passed");
    const dir = path.join(root, "runs/heal");
    await rm(path.join(dir, "events.ndjson"));
    const events = [
      {
        kind: "usage",
        source: "heal",
        billing: "metered",
        by: "conductor",
        seq: 1,
        t: 1,
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 5,
        cacheWriteTokens: 0,
        costUsd: 0.2,
        costUnknown: true,
      },
      {
        kind: "heal_result",
        by: "conductor",
        seq: 2,
        t: 2,
        step: "login",
        actor: "reader",
        sourceVersion: 1,
        version: 2,
        mode: "review",
        outcome,
        cache: "pending",
      },
    ];
    const log = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    await writeFile(path.join(dir, "events.ndjson"), log + "UNCOMMITTED_PRIVATE");
    await writeFile(
      path.join(dir, "run.json"),
      JSON.stringify({
        run: { id: "heal", flow: "Demo heal", startedAt: 100 },
        result: { verdict: "passed", finishedAt: 102 },
        eventIndex: { bytes: Buffer.byteLength(log), count: 2, lastSeq: 2, lastT: 2 },
      })
    );
    const query = parseRunsQuery(new URLSearchParams());
    expect(await adapter.runs(context, query)).toMatchObject({
      data: {
        rows: [
          {
            healCount: 1,
            healed: outcome === "passed",
            usageBreakdown: [
              {
                source: "heal",
                billing: "metered",
                usage: { inputTokens: 10, costUsd: 0.2, costUnknown: true },
              },
            ],
            usage: {
              inputTokens: 10,
              cacheReadTokens: 5,
              cacheWriteTokens: 0,
              costUnknown: true,
              costUsd: 0.2,
            },
          },
        ],
      },
    });
    await writeFile(path.join(dir, "events.ndjson"), "broken");
    expect(await adapter.runs(context, query)).toMatchObject({
      kind: "success",
      data: { rows: [{ id: "heal", evidenceUnavailable: true, usage: null }] },
    });
  }
);
