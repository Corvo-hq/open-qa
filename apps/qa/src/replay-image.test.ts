import { mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SecretRedactor } from "@corvo/qa-engine";
import { FileRunStore } from "./adapters/file-run-store";
import { DirArtifactStore } from "./adapters/dir-artifact-store";
import { scanRunArtifacts } from "./artifact-scan";
import { loadReplayImage } from "./replay-image";

let root: string;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});
it("loads only the source run's scanned, unchanged crop and rejects traversal or symlinks", async () => {
  root = await mkdtemp(join(tmpdir(), "replay-source-"));
  const runs = new FileRunStore(root),
    artifacts = new DirArtifactStore(root);
  const crop = "shots/12345678-1234-1234-1234-123456789abc-target.png";
  const path = `stage/${crop}`;
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=",
    "base64"
  );
  await runs.createRun({ id: "source", flow: "fixture", startedAt: 0 });
  await artifacts.put("source", { path, bytes: image.length, contentType: "image/png" }, image);
  expect(await loadReplayImage(root, "source", crop)).toBeUndefined();
  await runs.recordArtifactScan(
    "source",
    await scanRunArtifacts(root, "source", new SecretRedactor())
  );
  expect(await loadReplayImage(root, "source", crop)).toBe(image.toString("base64"));
  expect(await loadReplayImage(root, "other", crop)).toBeUndefined();
  expect(await loadReplayImage(root, "../source", crop)).toBeUndefined();
  expect(await loadReplayImage(root, "source", `../${crop}`)).toBeUndefined();
  const file = join(root, "runs/source", path);
  await writeFile(file, Buffer.from("changed"));
  expect(await loadReplayImage(root, "source", crop)).toBeUndefined();
  await writeFile(join(root, "copy.png"), image);
  await unlink(file);
  await symlink(join(root, "copy.png"), file);
  expect(await loadReplayImage(root, "source", crop)).toBeUndefined();
});
