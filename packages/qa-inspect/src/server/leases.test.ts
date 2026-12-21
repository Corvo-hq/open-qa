import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { holderProcess, localLeaseKeys, readLocalLock } from "./index";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function lockRoot() {
  const root = await mkdtemp(join(tmpdir(), "qa-inspect-locks-"));
  roots.push(root);
  return root;
}
const OWNER = "0f4c1b5e-8a7d-4f8e-9a51-6b0f00000001";

it("hashes names and canonical values the way the local pool locks them", () => {
  const a = localLeaseKeys("alice", { password: "p", email: "a@example.test" });
  const b = localLeaseKeys("alias", { email: "a@example.test", password: "p" });
  expect(a.name).not.toBe(b.name);
  // Key order does not matter: one account under two names shares the value lock.
  expect(a.value).toBe(b.value);
  expect(JSON.stringify(a)).not.toMatch(/a@example|password/);
});

it("reports free, held and interrupted locks without following links", async () => {
  const root = await lockRoot();
  const { name } = localLeaseKeys("alice", "v");
  expect(await readLocalLock(root, name)).toEqual({ state: "free" });
  await mkdir(join(root, "leases", name), { recursive: true });
  expect(await readLocalLock(root, name)).toMatchObject({
    state: "held",
    holder: { leaseId: null, runId: null },
  });
  await writeFile(
    join(root, "leases", name, OWNER),
    JSON.stringify({
      pid: 42,
      hostname: "box",
      startedAt: 1000,
      runId: "run-1",
      resource: "alice",
      expiresAt: 5000,
    })
  );
  expect(await readLocalLock(root, name)).toEqual({
    state: "held",
    holder: {
      leaseId: OWNER,
      runId: "run-1",
      resource: "alice",
      startedAt: 1000,
      expiresAt: 5000,
      pid: 42,
      hostname: "box",
    },
  });
  const other = localLeaseKeys("bob", "w").name;
  await mkdir(join(root, "elsewhere"));
  await symlink(join(root, "elsewhere"), join(root, "leases", other));
  expect(await readLocalLock(root, other)).toEqual({ state: "unreadable" });
  await expect(readLocalLock(root, "../escape")).rejects.toThrow("Invalid local lease key");
});

it.each(["", "leases"])("reports a linked %j lock directory as unreadable", async (linked) => {
  const root = await lockRoot();
  const { name } = localLeaseKeys("alice", "v");
  const outside = join(root, "outside");
  await mkdir(join(outside, "leases", name), { recursive: true });
  await writeFile(
    join(outside, "leases", name, OWNER),
    JSON.stringify({ runId: "someone-elses-run", expiresAt: 5000 })
  );
  const locks = join(root, "locks");
  if (linked) {
    await mkdir(locks);
    await symlink(join(outside, linked), join(locks, linked));
  } else await symlink(outside, locks);
  expect(await readLocalLock(locks, name)).toEqual({ state: "unreadable" });
});

it("does not wait on or read an owner that is not a small regular file", async () => {
  const root = await lockRoot();
  const held = { state: "held", holder: { leaseId: OWNER, runId: null, expiresAt: null } };
  const pipe = localLeaseKeys("pipe", "v").name;
  await mkdir(join(root, "leases", pipe), { recursive: true });
  execFileSync("mkfifo", [join(root, "leases", pipe, OWNER)]);
  expect(await readLocalLock(root, pipe)).toMatchObject(held);
  const large = localLeaseKeys("large", "v").name;
  await mkdir(join(root, "leases", large), { recursive: true });
  await writeFile(
    join(root, "leases", large, OWNER),
    JSON.stringify({ runId: "run-1" }) + " ".repeat(5000)
  );
  expect(await readLocalLock(root, large)).toMatchObject(held);
  const linked = localLeaseKeys("linked", "v").name;
  await mkdir(join(root, "leases", linked), { recursive: true });
  await writeFile(join(root, "owner.json"), JSON.stringify({ runId: "run-1" }));
  await symlink(join(root, "owner.json"), join(root, "leases", linked, OWNER));
  expect(await readLocalLock(root, linked)).toMatchObject(held);
}, 5000);

it("keeps a held lock when its owner file is corrupt", async () => {
  const root = await lockRoot();
  const { name } = localLeaseKeys("alice", "v");
  await mkdir(join(root, "leases", name), { recursive: true });
  await writeFile(join(root, "leases", name, OWNER), "{not json");
  expect(await readLocalLock(root, name)).toMatchObject({
    state: "held",
    holder: { leaseId: OWNER, runId: null },
  });
});

it("only calls a holder exited when its host matches and the PID is gone", () => {
  const holder = { pid: 7, hostname: "box" };
  expect(holderProcess(holder, { host: "box", alive: () => false })).toBe("exited");
  expect(holderProcess(holder, { host: "box", alive: () => true })).toBe("running");
  expect(holderProcess(holder, { host: "other", alive: () => false })).toBe("other-host");
  expect(holderProcess({ pid: null, hostname: "box" }, { host: "box" })).toBe("unknown");
  // The real probe sees this test process as running.
  expect(holderProcess({ pid: process.pid, hostname: "box" }, { host: "box" })).toBe("running");
});
