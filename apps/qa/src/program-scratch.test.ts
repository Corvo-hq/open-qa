import {
  chmod,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProgramScratch, removeProgramScratch } from "./program-scratch";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rm: vi.fn(actual.rm) };
});
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "program-scratch-test-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it("sweeps only old abandoned program scratch and never follows symlinks", async () => {
  const stale = join(root, "program-2147483647-stale");
  const linked = join(root, "program-2147483647-linked");
  const live = join(root, `program-${process.pid}-live`);
  const fresh = join(root, "program-2147483647-fresh");
  const other = join(root, "unrelated");
  for (const dir of [stale, live, fresh, other]) await mkdir(dir);
  await writeFile(join(other, "keep"), "unrelated data");
  await symlink(other, linked);
  await mkdir(join(stale, "locked"));
  await chmod(join(stale, "locked"), 0);
  for (const dir of [stale, live, other]) await utimes(dir, 0, 0);
  await lutimes(linked, 0, 0);
  const scratch = await createProgramScratch(root);
  await expect(lstat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(linked)).rejects.toMatchObject({ code: "ENOENT" });
  for (const dir of [live, fresh, other]) expect(await lstat(dir)).toBeDefined();
  expect((await lstat(root)).mode & 0o777).toBe(0o700);
  expect((await lstat(scratch)).mode & 0o777).toBe(0o700);
});

it("logs removal failure without rejecting or replacing the run result", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(rm).mockRejectedValueOnce(new Error("injected cleanup failure"));
  await expect(removeProgramScratch(root)).resolves.toBeUndefined();
  expect(warn).toHaveBeenCalledWith("Program scratch cleanup failed");
});

it("refuses a symlink scratch root", async () => {
  const linked = join(root, "linked");
  const target = join(root, "target");
  await mkdir(target);
  await symlink(target, linked);
  await expect(createProgramScratch(linked)).rejects.toThrow(
    "Program scratch root must be an owned directory"
  );
});
