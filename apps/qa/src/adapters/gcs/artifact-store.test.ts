import { expect, it, vi } from "vitest";
import { artifactStoreContract } from "@corvo/qa-engine/testing";
import { sha256 } from "../../db/event-chunks";
import {
  GcsArtifactStore,
  recordingFreeReport,
  UPLOAD_TTL_MS,
  REPORT_TTL_MS,
  RETENTION_MS,
  type ArtifactRun,
  type ArtifactCatalog,
  type StoredArtifact,
} from "./artifact-store";
import { GcsEventObjects } from "./client";
import { FakeGcs } from "./testing/fake-client";
import { SecretRedactor } from "@corvo/qa-engine";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
const now = 100000000;
function fixture() {
  const client = new FakeGcs();
  const run: ArtifactRun = {
    batchId: "b1",
    startedAt: now,
    keep: "all",
    verdict: null,
    scanned: {},
    publishedScanned: {},
  };
  const committed = new Map<string, StoredArtifact>();
  const catalog: ArtifactCatalog = {
    recordScan: vi.fn(async (_, scan) => {
      run.scanned = scan.status === "passed" ? scan.files : {};
    }),
    run: vi.fn(async (id) => (id === "r1" || id === "contract-run" ? run : undefined)),
    artifact: vi.fn(async (_, path) => committed.get(path)),
    commit: vi.fn(async (_, artifacts) => {
      for (const a of artifacts) {
        committed.set(a.path, a);
        run.publishedScanned[a.path] = a.sha256;
      }
    }),
    clear: vi.fn(async () => {
      for (const [path, a] of committed)
        if (path !== "report.html" || a.sha256 !== sha256(recordingFreeReport("r1")))
          committed.delete(path);
    }),
  };
  const store = new GcsArtifactStore(client, "p1", catalog, () => now);
  const data = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      view: "alice.web",
      calibrations: [],
      checkpoints: [],
      blocks: [],
    })
  );
  const artifact = {
    path: "views/alice.web/index.json",
    contentType: "application/json",
    bytes: data.length,
  };
  run.scanned[artifact.path] = sha256(data);
  return { client, run, catalog, store, committed, data, artifact };
}
it("passes the shared ArtifactStore contract with a fake bucket and trusted scan", async () => {
  const { client, store, run } = fixture();
  run.scanned["contract.bin"] = sha256(new Uint8Array([1, 2, 3]));
  await artifactStoreContract(store, async (url) =>
    client.read(new URL(url).pathname.slice("/fake-bucket/".length))
  );
});
it("scans uploaded gzip and embedded reports before publication and removes private scratch", async () => {
  const { store, client, catalog, run } = fixture();
  const scratch = await mkdtemp(join(tmpdir(), "gcs-scan-test-"));
  try {
    const path = "views/v/000001.ndjson.gz",
      data = gzipSync('{"value":"fixture-password"}\n');
    await client.write(`open-qa-runs/p1/b1/r1/s1/${path}`, data);
    const redactor = new SecretRedactor();
    redactor.add(["fixture-password"]);
    await expect(
      store.scanUpload(
        "r1",
        "s1",
        [{ path, bytes: data.length, contentType: "application/gzip" }],
        redactor,
        scratch
      )
    ).rejects.toThrow("sharing blocked");
    expect(run.scanned).toEqual({});
    expect(catalog.recordScan).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ status: "secret-leak" })
    );
    expect(await readdir(scratch)).toEqual([]);
    const safe = Buffer.from("offline safe report");
    await client.write("open-qa-runs/p1/b1/r1/s2/report.html", safe);
    const artifact = { path: "report.html", bytes: safe.length, contentType: "text/html" };
    await store.scanUpload("r1", "s2", [artifact], redactor, scratch);
    await store.commitUpload("r1", "s2", [artifact]);
    await store.reportUrl("r1");
    expect(await readdir(scratch)).toEqual([]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
it("uses one-hour create-only PUTs and seven-day attachment report links", async () => {
  const { client, store, run } = fixture();
  const destination = await store.uploadDestination("r1", "snapshot1", [
    "manifest.json",
    "views/v/000001.ndjson.gz",
    "assets/hash.woff2",
  ]);
  expect(destination.type).toBe("signed-urls");
  expect(client.signed[0]).toMatchObject({
    key: "open-qa-runs/p1/b1/r1/snapshot1/manifest.json",
    options: {
      action: "write",
      expires: now + UPLOAD_TTL_MS,
      contentType: "application/octet-stream",
      extensionHeaders: { "x-goog-if-generation-match": "0", "Cache-Control": "private, no-store" },
    },
  });
  const data = Buffer.from("offline report");
  run.scanned["report.html"] = sha256(data);
  await store.put(
    "r1",
    { path: "report.html", bytes: data.length, contentType: "text/html" },
    data
  );
  await store.reportUrl("r1");
  expect(client.signed.at(-1)?.options).toMatchObject({
    action: "read",
    expires: now + REPORT_TTL_MS,
    responseDisposition: 'attachment; filename="report.html"',
    responseType: "application/octet-stream",
  });
});
it("publishes a complete snapshot only after all uploads and trusted hashes verify", async () => {
  const { client, store, catalog, artifact, data, committed } = fixture();
  const destination = await store.uploadDestination("r1", "s1", [artifact.path]);
  if (destination.type !== "signed-urls") throw new Error("destination");
  const key = new URL(destination.urls[artifact.path]!).pathname.slice("/fake-bucket/".length);
  await expect(store.commitUpload("r1", "s1", [artifact])).rejects.toThrow("unavailable");
  expect(catalog.commit).not.toHaveBeenCalled();
  await client.write(key, data); // Simulated crash between PUT and SQL commit.
  expect(committed.size).toBe(0);
  await store.commitUpload("r1", "s1", [artifact]);
  await store.commitUpload("r1", "s1", [artifact]);
  expect(committed.size).toBe(1);
  client.data.set(key, Buffer.from("changed"));
  await expect(store.signedUrl("r1", artifact.path)).rejects.toThrow();
});
it.each([
  "../escape",
  "views/../x",
  "/absolute",
  "views/a\\b",
  "run.json",
  "trace.zip",
  "video.mp4",
])("rejects unsafe artifact %s before bucket access", async (path) => {
  const { client, store } = fixture();
  const write = vi.spyOn(client, "write");
  await expect(store.uploadDestination("r1", "s1", [path])).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  expect(client.signed).toEqual([]);
});
it("denies unauthorized runs, mismatched object scope, stale scans and expired retention", async () => {
  const { store, client, artifact, data, run, committed } = fixture();
  const read = vi.spyOn(client, "read");
  await expect(store.signedUrl("other", artifact.path)).rejects.toThrow("scope");
  expect(read).not.toHaveBeenCalled();
  await store.put("r1", artifact, data);
  const saved = committed.get(artifact.path)!;
  committed.set(artifact.path, { ...saved, objectKey: saved.objectKey.replace("/r1/", "/other/") });
  read.mockClear();
  await expect(store.signedUrl("r1", artifact.path)).rejects.toThrow("scope");
  expect(read).not.toHaveBeenCalled();
  committed.set(artifact.path, saved);
  run.publishedScanned = {};
  await expect(store.signedUrl("r1", artifact.path)).rejects.toThrow("scan");
  run.startedAt = now - RETENTION_MS;
  await expect(store.reportUrl("r1")).rejects.toThrow("expired");
});
it("removes replay/assets/embedded reports and seals pending PUTs while retaining safe events/report", async () => {
  const { store, client, run, artifact, data, committed } = fixture();
  const events = new GcsEventObjects(client, "p1");
  await events.putImmutable("events/p1/r1/chunk/hash.ndjson", data);
  await store.put("r1", artifact, data);
  const old = Buffer.from("report with embedded recording");
  run.scanned["report.html"] = sha256(old);
  await store.put("r1", { path: "report.html", bytes: old.length, contentType: "text/html" }, old);
  const destination = await store.uploadDestination("r1", "pending", [
    "assets/hash.png",
    "manifest.json",
  ]);
  run.keep = "failed";
  run.verdict = "passed";
  await expect(store.signedUrl("r1", artifact.path)).rejects.toThrow("removed");
  await expect(store.reportUrl("r1")).rejects.toThrow("exclude");
  await store.pruneRecordings("r1");
  expect(committed.size).toBe(0);
  if (destination.type !== "signed-urls") throw new Error("destination");
  const lateKey = new URL(destination.urls["assets/hash.png"]!).pathname.slice(
    "/fake-bucket/".length
  );
  await expect(client.write(lateKey, data)).rejects.toMatchObject({ code: 412 });
  expect(await events.read("events/p1/r1/chunk/hash.ndjson")).toEqual(data);
  for (const [key, bytes] of client.data)
    if (!key.includes("/events/") && !key.includes("/uploads-")) expect(bytes.length).toBe(0);
  const safe = recordingFreeReport("r1");
  run.scanned = { "report.html": sha256(safe) };
  await store.put(
    "r1",
    { path: "report.html", bytes: safe.length, contentType: "text/html" },
    safe
  );
  await store.pruneRecordings("r1");
  await store.reportUrl("r1");
  expect(committed.size).toBe(1);
});
it("makes cleanup retryable and refuses a reservation outside the run", async () => {
  const { store, run, client } = fixture();
  await store.uploadDestination("r1", "s1", ["assets/x"]);
  run.keep = "failed";
  run.verdict = "passed";
  vi.spyOn(client, "erase").mockRejectedValueOnce(new Error("private signed URL"));
  await expect(store.pruneRecordings("r1")).rejects.toThrow("GCS recording cleanup failed");
  await store.pruneRecordings("r1");
  const marker = [...client.data.keys()].find((k) => k.includes("/uploads-"))!;
  client.data.set(marker, Buffer.from(JSON.stringify(["open-qa-runs/p1/b1/other/assets/x"])));
  await expect(store.pruneRecordings("r1")).rejects.toThrow("GCS recording cleanup failed");
});
it("uses immutable scoped event objects with bounded and sanitized errors", async () => {
  const client = new FakeGcs();
  const objects = new GcsEventObjects(client, "p1");
  const key = "events/p1/r1/chunk/hash.ndjson",
    data = Buffer.from("safe events");
  await objects.putImmutable(key, data);
  await objects.putImmutable(key, data);
  await expect(objects.putImmutable(key, Buffer.from("conflict"))).rejects.toThrow("conflict");
  await expect(objects.read("events/p2/r1/chunk/hash.ndjson")).rejects.toThrow("scope");
  await objects.remove(key);
  await objects.remove(key);
  await expect(objects.read(key)).rejects.toThrow("unavailable");
  vi.spyOn(client, "write").mockRejectedValueOnce(new Error("signed URL private"));
  await expect(objects.putImmutable(key, data)).rejects.toThrow("GCS event upload failed");
});

it.each(["block", "asset"])(
  "rejects a scanned snapshot with a missing replay %s before publication",
  async (kind) => {
    const { store, client, committed } = fixture();
    const data = gzipSync('{"type":4,"timestamp":1,"data":{}}\n');
    const hash = sha256(data);
    const missing = kind === "block" ? "views/v/000001.ndjson.gz" : `assets/${hash}`;
    const indexPath = kind === "block" ? "views/v/index.json" : "assets/index.json";
    const range = { first: 1, last: 1 };
    const index = Buffer.from(
      JSON.stringify(
        kind === "block"
          ? {
              schemaVersion: 1,
              view: "v",
              calibrations: [],
              checkpoints: [],
              blocks: [
                {
                  path: "000001.ndjson.gz",
                  seq: range,
                  timestamp: range,
                  t: range,
                  bytes: data.length,
                  rawBytes: 1,
                  sha256: hash,
                  checkpoint: null,
                },
              ],
            }
          : { "https://fixture.test/font": { hash, mime: "font/woff2", bytes: data.length } }
      )
    );
    await client.write(`open-qa-runs/p1/b1/r1/s1/${indexPath}`, index);
    const artifacts = [{ path: indexPath, bytes: index.length, contentType: "application/json" }];
    const scratch = await mkdtemp(join(tmpdir(), "gcs-completeness-"));
    try {
      await store.scanUpload("r1", "s1", artifacts, new SecretRedactor(), scratch);
      await expect(store.commitUpload("r1", "s1", artifacts)).rejects.toThrow(
        "Incomplete replay snapshot"
      );
      expect(committed.size).toBe(0);
      await client.write(`open-qa-runs/p1/b1/r1/s1/${missing}`, data);
      artifacts.push({ path: missing, bytes: data.length, contentType: "application/gzip" });
      await store.scanUpload("r1", "s1", artifacts, new SecretRedactor(), scratch);
      await store.commitUpload("r1", "s1", artifacts);
      expect(committed.size).toBe(2);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
);

it.each(["open-qa-runs"])(
  "reads scoped %s artifacts and removes reservations safely",
  async (namespace) => {
    const { client, run, store, committed, artifact, data } = fixture();
    const objectKey = `${namespace}/p1/b1/r1/s1/${artifact.path}`;
    await client.write(objectKey, data);
    committed.set(artifact.path, { ...artifact, objectKey, sha256: sha256(data) });
    run.publishedScanned[artifact.path] = sha256(data);
    expect(await store.signedUrl("r1", artifact.path)).toContain(`/${namespace}/p1/b1/r1/`);
    const foreign = `${namespace}/p2/b1/r1/s1/${artifact.path}`;
    await client.write(foreign, data);
    committed.set(artifact.path, { ...artifact, objectKey: foreign, sha256: sha256(data) });
    await expect(store.signedUrl("r1", artifact.path)).rejects.toThrow("scope denied");
    run.keep = "failed";
    run.verdict = "passed";
    const planned = `${namespace}/p1/b1/r1/s1/late.json`;
    await client.write(
      `${namespace}/p1/b1/r1/s1/uploads-${"a".repeat(64)}.json`,
      Buffer.from(JSON.stringify([planned]))
    );
    await store.pruneRecordings("r1");
    expect(await client.read(objectKey)).toHaveLength(0);
    expect(await client.read(planned)).toHaveLength(0);
    expect(await client.read(foreign)).toEqual(data);
  }
);

it("enforces immutable event chunks and refuses foreign namespaces", async () => {
  const client = new FakeGcs();
  const objects = new GcsEventObjects(client, "p1");
  const key = "events/p1/r1/chunk.json";
  await client.write(`open-qa-runs/${key}`, Buffer.from("old"));
  expect(Buffer.from(await objects.read(key)).toString()).toBe("old");
  await expect(objects.putImmutable(key, Buffer.from("new"))).rejects.toThrow(
    "Immutable object content conflict"
  );
  await objects.putImmutable(key, Buffer.from("old"));
  expect(Buffer.from(await client.read(`open-qa-runs/${key}`)).toString()).toBe("old");
  for (const bad of [
    "events/p2/r1/chunk.json",
    "open-qa-runs/p2/b/r/s/file",
    "open-qa-runs/p1/../secret",
    "other-runs/p1/b/r/s/file",
  ])
    await expect(objects.read(bad)).rejects.toThrow();
  vi.spyOn(client, "read").mockRejectedValueOnce(
    Object.assign(new Error("private"), { code: 403 })
  );
  await expect(objects.read(key)).rejects.toThrow("GCS event object unavailable");
  expect(client.read).toHaveBeenCalledTimes(1);
  await objects.remove(key);
  expect(client.data.size).toBe(0);
});

it("reads the exact recording-free report without allowing other retained content", async () => {
  const { client, run, store, committed } = fixture();
  const data = Buffer.from(recordingFreeReport("r1"));
  const objectKey = "open-qa-runs/p1/b1/r1/s1/report.html";
  await client.write(objectKey, data);
  committed.set("report.html", {
    path: "report.html",
    bytes: data.length,
    contentType: "text/html",
    objectKey,
    sha256: sha256(data),
  });
  run.publishedScanned["report.html"] = sha256(data);
  run.keep = "failed";
  run.verdict = "passed";
  expect(await store.signedUrl("r1", "report.html")).toContain("open-qa-runs/p1/b1/r1");
});
