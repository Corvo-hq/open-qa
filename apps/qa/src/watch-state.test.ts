import { mkdtemp, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readWatchState, removeWatchState, writeWatchState } from "./watch-state";

it("stores screen capabilities privately outside run artifacts and removes them on finish", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-watch-"));
  const access = { url: "https://4101-fake.e2b.app/watch", token: "a".repeat(64) };
  try {
    expect(await readWatchState(root, "run")).toBeUndefined();
    await writeWatchState(root, "run", access);
    expect(await readWatchState(root, "run")).toEqual(access);
    expect((await stat(join(root, ".watch/run.json"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, ".watch"))).mode & 0o777).toBe(0o700);
    await removeWatchState(root, "run");
    expect(await readWatchState(root, "run")).toBeUndefined();
    await expect(
      writeWatchState(root, "run", { url: "https://fake.test/watch#unsafe", token: "a".repeat(64) })
    ).rejects.toThrow();
    await rm(join(root, ".watch"), { recursive: true });
    await symlink(root, join(root, ".watch"));
    await expect(readWatchState(root, "run")).rejects.toThrow("Cannot read private screen access");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
