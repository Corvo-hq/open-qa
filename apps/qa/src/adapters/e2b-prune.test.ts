import { expect, it, vi } from "vitest";
import { pruneQaSandboxes } from "./e2b-prune";
import type { QaE2bClient, QaSandboxInfo } from "./e2b-client";

const metadata = {
  owner: "open-qa",
  schema: "2",
  projectId: "project",
  runId: "run",
  batchId: "batch",
  template: "open-qa-stage-s:" + "a".repeat(20),
  expiresAt: "100",
};
function fixture(entries: QaSandboxInfo[]) {
  const client: QaE2bClient = {
    create: vi.fn(),
    async *list() {
      yield* entries;
    },
    kill: vi.fn(async () => {}),
  };
  return {
    client,
    projectId: "project",
    isFinished: vi.fn(async (_id: string, _batch: string) => false),
  };
}
it("reaps only confirmed finished QA runs, never product, foreign or malformed sandboxes", async () => {
  const f = fixture([
    { id: "orphan", metadata },
    ...[
      { owner: "product" },
      { projectId: "other" },
      { schema: "1" },
      { template: "product:latest" },
      { expiresAt: "NaN" },
      { runId: "../run" },
      { batchId: "" },
    ].map((patch, i) => ({ id: `invalid-${i}`, metadata: { ...metadata, ...patch } })),
    { id: "legacy", metadata: {} },
  ]);
  f.isFinished.mockResolvedValue(true);
  expect(await pruneQaSandboxes(f)).toEqual({
    inspected: 9,
    eligible: 1,
    killed: 1,
    skipped: 8,
    failed: 0,
  });
  expect(f.client.kill).toHaveBeenCalledExactlyOnceWith("orphan");
  expect(f.isFinished).toHaveBeenCalledExactlyOnceWith("run", "batch");
});
it("checks terminal state with batch identity and preserves active or unknown runs", async () => {
  const f = fixture(
    ["finished", "active", "unknown"].map((id) => ({
      id,
      metadata: { ...metadata, runId: id, expiresAt: "300" },
    }))
  );
  f.isFinished.mockImplementation(async (id: string) => id === "finished");
  expect(await pruneQaSandboxes(f)).toMatchObject({ killed: 1, skipped: 2 });
  expect(f.isFinished).toHaveBeenCalledWith("finished", "batch");
  expect(f.client.kill).toHaveBeenCalledExactlyOnceWith("finished");
});
it("reports eligible sandboxes without deleting in dry-run mode", async () => {
  const f = fixture([{ id: "orphan", metadata }]);
  f.isFinished.mockResolvedValue(true);
  expect(await pruneQaSandboxes({ ...f, dryRun: true })).toMatchObject({ eligible: 1, killed: 0 });
  expect(f.client.kill).not.toHaveBeenCalled();
});
it("continues after cleanup failures and reports partial failure", async () => {
  const f = fixture(["broken", "other"].map((id) => ({ id, metadata })));
  f.isFinished.mockResolvedValue(true);
  vi.mocked(f.client.kill).mockRejectedValueOnce(new Error("private-provider-message"));
  expect(await pruneQaSandboxes(f)).toMatchObject({ failed: 1, killed: 1 });
});
it("propagates listing failures instead of claiming everything was cleaned", async () => {
  const f = fixture([]);
  f.client.list = async function* () {
    yield* [];
    throw new Error("QA_E2B_LIST_FAILED");
  };
  await expect(pruneQaSandboxes(f)).rejects.toThrow("QA_E2B_LIST_FAILED");
});

it.each([3 * 60_000, -3 * 60_000])(
  "preserves another host's active run despite clock skew %i",
  async (skew) => {
    const now = Date.now();
    const f = fixture([
      { id: "active-elsewhere", metadata: { ...metadata, expiresAt: String(now + 120_000) } },
    ]);
    vi.spyOn(Date, "now").mockReturnValue(now + skew);
    try {
      expect(await pruneQaSandboxes(f)).toMatchObject({ killed: 0, skipped: 1 });
      expect(f.isFinished).toHaveBeenCalledWith("run", "batch");
      expect(f.client.kill).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  }
);

it("preserves unknown runs when terminal-state lookup fails", async () => {
  const f = fixture([{ id: "unknown-elsewhere", metadata }]);
  f.isFinished.mockRejectedValue(new Error("Store unavailable"));
  expect(await pruneQaSandboxes(f)).toMatchObject({ eligible: 0, killed: 0, failed: 1 });
  expect(f.client.kill).not.toHaveBeenCalled();
});

it("cleans matching ownership and rejects unknown schema, owner and project", async () => {
  const current = {
    ...metadata,
    owner: "open-qa",
    schema: "2",
    template: "open-qa-stage-s:" + "a".repeat(20),
  };
  const f = fixture([
    { id: "old", metadata },
    { id: "new", metadata: current },
    { id: "crossed", metadata: { ...current, schema: "1" } },
    { id: "crossed-owner", metadata: { ...metadata, owner: "other-qa" } },
    { id: "foreign", metadata: { ...current, projectId: "foreign" } },
  ]);
  f.isFinished.mockResolvedValue(true);
  expect(await pruneQaSandboxes(f)).toEqual({
    inspected: 5,
    eligible: 2,
    killed: 2,
    skipped: 3,
    failed: 0,
  });
  expect(vi.mocked(f.client.kill).mock.calls).toEqual([["old"], ["new"]]);
});
