import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { acquireLock, lockConflict, releaseLock } from "./local-files.ts";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-lock-"));
  roots.push(root);
  return join(root, "lock");
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("identifies a live holder and leaves its lock intact", async () => {
  const directory = await fixture();
  const owner = randomUUID();
  expect(await acquireLock(directory, owner, { runId: "live-run" })).toBe(true);
  expect(await acquireLock(directory, randomUUID(), { runId: "other" })).toBe(false);
  expect(await lockConflict(directory)).toContain(`pid ${process.pid}`);
  expect(await lockConflict(directory)).toContain("live-run");
  await releaseLock(directory, owner);
});

it("identifies an exited holder so only its abandoned lock can be removed", async () => {
  const directory = await fixture();
  const owner = randomUUID();
  const source = `import { acquireLock } from ${JSON.stringify(new URL("./local-files.ts", import.meta.url).href)};
    await acquireLock(process.argv[1], process.argv[2], {runId: "exited-run"});`;
  await promisify(execFile)(process.execPath, [
    "--import",
    "tsx",
    "--input-type=module",
    "-e",
    source,
    directory,
    owner,
  ]);
  const metadata = JSON.parse(await readFile(join(directory, owner), "utf8"));
  expect(metadata.pid).not.toBe(process.pid);
  expect(await lockConflict(directory)).toContain("exited-run");
  expect(await lockConflict(directory)).toContain(directory);
  expect(await acquireLock(directory, randomUUID(), { runId: "other" })).toBe(false);
  await rm(directory, { recursive: true });
  const next = randomUUID();
  expect(await acquireLock(directory, next, { runId: "recovered" })).toBe(true);
  await releaseLock(directory, owner);
  expect(await acquireLock(directory, randomUUID(), { runId: "other" })).toBe(false);
  await releaseLock(directory, next);
});

it("provides a targeted recovery path for interrupted lock initialization", async () => {
  const directory = await fixture();
  await mkdir(directory);
  expect(await lockConflict(directory)).toContain("owner unavailable");
  expect(await lockConflict(directory)).toContain(directory);
  await rm(directory, { recursive: true });
  const owner = randomUUID();
  expect(await acquireLock(directory, owner, { runId: "recovered" })).toBe(true);
  await releaseLock(directory, owner);
});

it("handles corrupt owner metadata without exposing its contents", async () => {
  const directory = await fixture();
  await mkdir(directory);
  const file = join(directory, randomUUID());
  for (const data of ["null", '{"token":"fake-secret"}', '{"token":"fake-secret"']) {
    await writeFile(file, data);
    expect(await lockConflict(directory)).toContain("owner unavailable");
    expect(await lockConflict(directory)).not.toContain("fake-secret");
  }
});
