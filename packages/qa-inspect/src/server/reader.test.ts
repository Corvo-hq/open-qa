import { mkdtemp, mkdir, rm, writeFile, symlink, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FileRunReader, readArtifact, ReplayReader, ArtifactReader } from "./index";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-inspect-"));
  roots.push(root);
  const dir = join(root, "runs", "one");
  await mkdir(dir, { recursive: true });
  const rows = [
    { seq: 1, t: 0, kind: "run_phase", phase: "queued", by: "conductor" },
    { seq: 3, t: 10, kind: "run_finished", verdict: "passed", by: "conductor" },
  ];
  const data = rows.map((row) => JSON.stringify(row) + "\n").join("");
  const stored = {
    run: {
      id: "one",
      flow: "test",
      startedAt: 100,
      metadata: {
        private: "SECRET_SENTINEL",
        executionSnapshot: { schemaVersion: 99, secret: "SECRET_SENTINEL" },
      },
    },
    eventIndex: { bytes: Buffer.byteLength(data), count: 2, lastSeq: 3, lastT: 10 },
    result: { verdict: "passed", finishedAt: 110 },
  };
  await writeFile(join(dir, "run.json"), JSON.stringify(stored));
  await writeFile(join(dir, "events.ndjson"), data + '{"uncommitted":"SECRET_SENTINEL');
  return { root, dir, data, stored, reader: new FileRunReader(root) };
}
it("reads committed pages and strips unknown metadata and snapshots", async () => {
  const { reader } = await fixture();
  expect(await reader.readEvents("one", { limit: 1 })).toMatchObject({
    events: [{ seq: 1 }],
    nextCursor: 1,
  });
  expect(await reader.readEvents("one", { afterSeq: 1, limit: 1 })).toMatchObject({
    events: [{ seq: 3 }],
    nextCursor: null,
  });
  const run = await reader.readRun("one");
  expect(run.projection.status.status).toBe("passed");
  expect(run.executionSnapshot.status).toBe("unsupported");
  expect(JSON.stringify(run)).not.toContain("SECRET_SENTINEL");
});
it("retries a missing artifact root and caches the successful resolution", async () => {
  const { root } = await fixture();
  const directory = join(root, "later");
  const reader = new ArtifactReader(directory);
  await expect(reader.read("run.json")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(reader.read("run.json")).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(directory);
  await writeFile(join(directory, "run.json"), "{}");
  expect((await reader.read("run.json")).toString()).toBe("{}");
  expect(reader.canonicalRoot()).toBe(reader.canonicalRoot());
});
it("lists new runs when a previously missing root is created", async () => {
  const { root, stored } = await fixture();
  const directory = join(root, "later");
  const reader = new FileRunReader(directory);
  expect(await reader.listRuns()).toEqual({ runs: [], nextCursor: null, skipped: 0 });
  const runDirectory = join(directory, "runs", "one");
  await mkdir(runDirectory, { recursive: true });
  await writeFile(join(runDirectory, "run.json"), JSON.stringify(stored));
  expect(await reader.listRuns()).toMatchObject({
    runs: [{ run: { id: "one" } }],
    nextCursor: null,
    skipped: 0,
  });
});
it.each(["truncated", "half line", "wrong count", "wrong sequence", "corrupt", "oversize"])(
  "rejects %s without exposing input in error messages or causes",
  async (kind) => {
    const { dir, data, stored, reader } = await fixture();
    if (kind === "truncated") await writeFile(join(dir, "events.ndjson"), data.slice(0, -2));
    if (kind === "half line") {
      stored.eventIndex.bytes--;
      await writeFile(join(dir, "events.ndjson"), data);
    }
    if (kind === "wrong count") stored.eventIndex.count++;
    if (kind === "wrong sequence") stored.eventIndex.lastSeq++;
    if (kind === "corrupt")
      await writeFile(join(dir, "events.ndjson"), "SECRET_SENTINEL".padEnd(data.length, " "));
    if (kind === "oversize")
      await writeFile(join(dir, "run.json"), "SECRET_SENTINEL".repeat(100000));
    else await writeFile(join(dir, "run.json"), JSON.stringify(stored));
    await expect(reader.readRun("one")).rejects.toThrow("Could not read QA run data");
    try {
      await reader.readRun("one");
    } catch (error) {
      expect(String(error)).not.toContain("SECRET_SENTINEL");
      expect(error).not.toHaveProperty("cause");
    }
  }
);
it("rejects traversal and symlinks below the trusted root", async () => {
  const { root, dir, reader } = await fixture();
  await expect(reader.readRun("../one")).rejects.toThrow("Invalid run ID");
  await expect(readArtifact(dir, "../run.json")).rejects.toThrow("Unsafe");
  await symlink(join(dir, "run.json"), join(dir, "linked.json"));
  await expect(readArtifact(dir, "linked.json")).rejects.toThrow();
  await symlink(dir, join(root, "alias"));
  await expect(readArtifact(root, "alias/run.json")).rejects.toThrow("Unsafe");
  await symlink(dir, join(root, "runs", "alias"));
  await expect(new FileRunReader(root).readMetadata("alias")).rejects.toThrow(
    "Could not read QA run data"
  );
});
it("uses stable pagination for identical timestamps, without reading recordings", async () => {
  const { dir, stored, reader, root } = await fixture();
  await mkdir(join(dir, "stage"));
  await writeFile(join(dir, "stage", "manifest.json"), "SECRET_SENTINEL");
  const second = join(root, "runs", "two");
  await mkdir(second);
  await writeFile(
    join(second, "run.json"),
    JSON.stringify({ ...stored, run: { ...stored.run, id: "two" } })
  );
  const first = await reader.listRuns({ limit: 1 });
  expect(first.runs[0]?.run.id).toBe("one");
  expect((await reader.listRuns({ limit: 1, cursor: first.nextCursor! })).runs[0]?.run.id).toBe(
    "two"
  );
  expect((await reader.readRun("one")).projection.verdict).toBe("passed");
  await expect(new ReplayReader(join(dir, "stage")).manifest()).rejects.toThrow(
    "Could not read replay manifest"
  );
});

it("bounds committed event lines and full projections", async () => {
  const { reader, dir, stored } = await fixture();
  const raw = "SECRET_SENTINEL".padEnd(1024 * 1024 + 1, " ") + "\n";
  stored.eventIndex.bytes = Buffer.byteLength(raw);
  await writeFile(join(dir, "events.ndjson"), raw);
  await writeFile(join(dir, "run.json"), JSON.stringify(stored));
  await expect(reader.readEvents("one")).rejects.toThrow("Could not read QA run data");
  stored.eventIndex.bytes = 64 * 1024 * 1024 + 1;
  await writeFile(join(dir, "run.json"), JSON.stringify(stored));
  await expect(reader.readRun("one")).rejects.toThrow("Could not read QA run data");
});

it.each([undefined, { schemaVersion: 1, secret: "SECRET_SENTINEL" }])(
  "uses safe snapshot states for %j",
  async (executionSnapshot) => {
    const { reader, dir, stored } = await fixture();
    await writeFile(
      join(dir, "run.json"),
      JSON.stringify({ ...stored, run: { ...stored.run, metadata: { executionSnapshot } } })
    );
    const row = await reader.readMetadata("one");
    expect(row.executionSnapshot.status).toBe(executionSnapshot ? "invalid" : "not-recorded");
    expect(JSON.stringify(row)).not.toContain("SECRET_SENTINEL");
  }
);

it("accepts symlink ancestors of the trusted root, but rejects descendants", async () => {
  const { root, reader } = await fixture();
  const parent = await mkdtemp(join(tmpdir(), "qa-inspect-link-"));
  roots.push(parent);
  await symlink(root, join(parent, "link"));
  expect(await new FileRunReader(join(parent, "link")).readRun("one")).toEqual(
    await reader.readRun("one")
  );
  expect(await readArtifact(join(parent, "link", "runs", "one"), "run.json")).toBeInstanceOf(
    Buffer
  );
  await symlink(join(root, "runs"), join(root, "linked-runs"));
  await expect(readArtifact(root, "linked-runs/one/run.json")).rejects.toThrow("Unsafe");
});

it("reports corrupt and symlinked run entries as skipped", async () => {
  const { root, reader, dir } = await fixture();
  await mkdir(join(root, "runs", "broken"));
  await symlink(dir, join(root, "runs", "linked"));
  expect(await reader.listRuns()).toMatchObject({ runs: [{ run: { id: "one" } }], skipped: 2 });
});

it("bounds event pages even when an oversized committed file exists", async () => {
  const { reader, dir, stored } = await fixture();
  stored.eventIndex.bytes = 64 * 1024 * 1024 + 1;
  const handle = await open(join(dir, "events.ndjson"), "w");
  try {
    await handle.truncate(stored.eventIndex.bytes);
  } finally {
    await handle.close();
  }
  await writeFile(join(dir, "run.json"), JSON.stringify(stored));
  const opened = vi.spyOn(ArtifactReader.prototype, "open");
  try {
    await expect(reader.readEvents("one", { limit: 1 })).rejects.toThrow(
      "Could not read QA run data"
    );
    expect(opened).not.toHaveBeenCalledWith(expect.stringContaining("events.ndjson"));
  } finally {
    opened.mockRestore();
  }
});

it.each([
  ["preview-eu", "preview-eu"],
  ["https://example.test/?token=x", null],
  [42, null],
])(
  "projects a validated legacy target %s without synthesizing a snapshot",
  async (target, expected) => {
    const { reader, dir, stored } = await fixture();
    await writeFile(
      join(dir, "run.json"),
      JSON.stringify({ ...stored, run: { ...stored.run, metadata: { target } } })
    );
    expect(await reader.readMetadata("one")).toMatchObject({
      target: expected,
      executionSnapshot: { status: "not-recorded" },
    });
  }
);
