import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
  stat,
  appendFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { flushReplayArtifacts } from "./replay-artifacts";
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "replay-export-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
it("exports only artifacts, retains the run store and permits idempotent retries", async () => {
  const source = join(root, "work"),
    target = join(root, "run/stage");
  await mkdir(join(source, "views/v"), { recursive: true });
  await writeFile(join(source, "stage.json"), "private configuration");
  await writeFile(join(source, "manifest.json"), "{}");
  await writeFile(join(source, "views/v/unfinished.tmp"), "partial");
  await mkdir(join(root, "run"));
  await writeFile(join(root, "run/run.json"), "committed store");
  const result = await flushReplayArtifacts(source, target);
  expect(result.map((file) => file.path)).toEqual(["manifest.json"]);
  expect(await flushReplayArtifacts(source, target)).toEqual(result);
  expect(await readFile(join(root, "run/run.json"), "utf8")).toBe("committed store");
  await expect(flushReplayArtifacts(source, join(root, "run"))).rejects.toMatchObject({
    code: "reserved_destination",
  });
  await writeFile(join(target, "manifest.json"), "different");
  await expect(flushReplayArtifacts(source, target)).rejects.toMatchObject({
    code: "artifact_exists",
  });
});
it("rejects overlapping and symlinked sources or destination ancestors", async () => {
  const source = join(root, "work");
  await mkdir(join(source, "assets"), { recursive: true });
  await expect(flushReplayArtifacts(source, join(source, "out"))).rejects.toMatchObject({
    code: "unsafe_destination",
  });
  await symlink(root, join(root, "alias"));
  await expect(flushReplayArtifacts(source, join(root, "alias/work/out"))).rejects.toMatchObject({
    code: "unsafe_destination",
  });
  await writeFile(join(root, "private"), "private");
  await symlink(join(root, "private"), join(source, "assets/secret"));
  await expect(flushReplayArtifacts(source, join(root, "out"))).rejects.toMatchObject({
    code: "unsafe_artifact",
  });
});

it("exports an exact snapshot and extends only append-only event log retries", async () => {
  const source = join(root, "work"),
    target = join(root, "out");
  await mkdir(source);
  await writeFile(join(source, "events.ndjson"), "first\n");
  const initial = await flushReplayArtifacts(source, target);
  expect(initial[0]?.bytes).toBe(Buffer.byteLength(await readFile(join(target, "events.ndjson"))));
  await appendFile(join(source, "events.ndjson"), "second\n");
  const next = await flushReplayArtifacts(source, target);
  expect(next[0]?.bytes).toBe(13);
  expect(await readFile(join(target, "events.ndjson"), "utf8")).toBe("first\nsecond\n");
  expect((await stat(target)).mode & 0o777).toBe(0o700);
  expect((await stat(join(target, "events.ndjson"))).mode & 0o777).toBe(0o600);
  await writeFile(join(source, "events.ndjson"), "rewritten\n");
  await expect(flushReplayArtifacts(source, target)).rejects.toMatchObject({
    code: "artifact_exists",
  });
});
it("allows canonical ancestor aliases but rejects links below the destination", async () => {
  const source = join(root, "work"),
    target = join(root, "alias/out");
  await mkdir(join(source, "views/v"), { recursive: true });
  await writeFile(join(source, "views/v/index.json"), "{}");
  await symlink(root, join(root, "alias"));
  await flushReplayArtifacts(source, target);
  await rm(join(root, "out/views"), { recursive: true });
  await mkdir(join(root, "elsewhere"));
  await symlink(join(root, "elsewhere"), join(root, "out/views"));
  await expect(flushReplayArtifacts(source, target)).rejects.toMatchObject({
    code: "unsafe_destination",
  });
});
