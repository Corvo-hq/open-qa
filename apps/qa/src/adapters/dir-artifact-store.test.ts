import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { artifactStoreContract } from "@corvo/qa-engine/testing";
import { SecretRedactor } from "@corvo/qa-engine";
import { FileRunStore } from "./file-run-store";
import { scanRunArtifacts } from "../artifact-scan";
import { DirArtifactStore } from "./dir-artifact-store.ts";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-artifacts-"));
  roots.push(root);
  return { root, store: new DirArtifactStore(root) };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("passes the shared ArtifactStore contract using local file URLs", async () => {
  const { root, store } = await fixture();
  const runs = new FileRunStore(root);
  await runs.createRun({ id: "contract-run", flow: "contract", startedAt: 0 });
  await artifactStoreContract(
    {
      put: store.put.bind(store),
      signedUrl: async (run, path, expiry) => {
        await runs.recordArtifactScan(run, await scanRunArtifacts(root, run, new SecretRedactor()));
        return store.signedUrl(run, path, expiry);
      },
    },
    async (url) => readFile(new URL(url))
  );
});

it("stores nested rrweb artifacts and verifies their byte count", async () => {
  const { root, store } = await fixture();
  await store.put(
    "r1",
    { path: "views/alice.web/index.json", bytes: 2, contentType: "application/json" },
    new Uint8Array([123, 125])
  );
  expect(await readFile(join(root, "runs/r1/views/alice.web/index.json"), "utf8")).toBe("{}");
  await expect(
    store.put("r1", { path: "bad", bytes: 5, contentType: "text/plain" }, new Uint8Array())
  ).rejects.toThrow("byte");
  await expect(store.signedUrl("r1", "missing", 10)).rejects.toThrow();
});

it.each([
  "../escape",
  "/absolute",
  "a/../../escape",
  "a\\b",
  "a/./b",
  "run.json",
  "events.ndjson",
  "run.json/nested",
  "events.ndjson/nested",
])("rejects unsafe or reserved artifact paths: %s", async (path) => {
  const { store } = await fixture();
  await expect(
    store.put("r1", { path, bytes: 0, contentType: "text/plain" }, new Uint8Array())
  ).rejects.toThrow();
});

it("rejects symlinked directories and files on writes and reads", async () => {
  const { root, store } = await fixture();
  await store.put("r1", { path: "safe", bytes: 0, contentType: "text/plain" }, new Uint8Array());
  await symlink(root, join(root, "runs/r1/escape"));
  await expect(
    store.put("r1", { path: "escape/out", bytes: 0, contentType: "text/plain" }, new Uint8Array())
  ).rejects.toThrow("symbolic");
  await symlink(join(root, "runs/r1/safe"), join(root, "runs/r1/link"));
  await expect(store.signedUrl("r1", "link", 1)).rejects.toThrow("symbolic");
});
