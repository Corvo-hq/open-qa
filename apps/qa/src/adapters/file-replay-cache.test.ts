import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { replayCacheKey, SecretRedactor, type ReplayCacheDraft } from "@corvo/qa-engine";
import { FileReplayCache } from "./file-replay-cache";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
const draft: ReplayCacheDraft = {
  schemaVersion: 1,
  key: {
    flowKey: "smoke",
    stepHash: "a".repeat(64),
    actor: "visitor",
    targetOriginHash: "c".repeat(64),
  },
  runId: "run-1",
  step: "open",
  createdAt: 1,
  commands: [
    {
      tool: "web_fill",
      args: { value: "{{secrets.password}}" },
      target: { layer: "semantic", role: "textbox", name: "Password" },
    },
  ],
  postconditions: [{ type: "web.url", matches: "/ready" }],
};
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-replay-cache-"));
  roots.push(root);
  return { root, cache: new FileReplayCache(root) };
}
it("persists immutable versions across instances and serializes concurrent writers", async () => {
  const { root, cache } = await fixture();
  expect(await cache.latest(draft.key)).toBeUndefined();
  await Promise.all(Array.from({ length: 4 }, () => new FileReplayCache(root).append(draft)));
  expect((await cache.history(draft.key)).map((entry) => entry.version)).toEqual([1, 2, 3, 4]);
  expect((await cache.latest(draft.key))?.version).toBe(4);
  expect(await cache.history({ ...draft.key, actor: "admin" })).toEqual([]);
  const otherTarget = { ...draft.key, targetOriginHash: "d".repeat(64) };
  expect(await cache.latest(otherTarget)).toBeUndefined();
  expect((await cache.append({ ...draft, key: otherTarget })).version).toBe(1);
  expect((await cache.latest(draft.key))?.version).toBe(4);
  expect(
    await readFile(join(root, "cache", `${replayCacheKey(draft.key)}.json`), "utf8")
  ).toContain("{{secrets.password}}");
});
it("rejects corrupt histories and symlinks without overwriting their targets", async () => {
  const { root, cache } = await fixture();
  await cache.append(draft);
  const file = join(root, "cache", `${replayCacheKey(draft.key)}.json`);
  await writeFile(file, "{}");
  await expect(cache.append(draft)).rejects.toThrow();
  await rm(file);
  const outside = join(root, "outside.json");
  await writeFile(outside, "[]");
  await symlink(outside, file);
  await expect(cache.latest(draft.key)).rejects.toThrow();
  expect(await readFile(outside, "utf8")).toBe("[]");
});

it("keeps T1 replacements pending across instances until explicit approval", async () => {
  const { root, cache } = await fixture();
  await cache.append(draft);
  const healed = await cache.append({
    ...draft,
    healedBy: "fake-healer",
    healing: { sourceVersion: 1, mode: "review" },
    approval: "pending",
  });
  expect((await cache.latest(draft.key))?.version).toBe(1);
  const reopened = new FileReplayCache(root);
  const [pending] = await reopened.pending(draft.key);
  expect(pending.version).toBe(2);
  await reopened.approve(`${replayCacheKey(draft.key)}:${healed.version}`);
  expect(await cache.latest(draft.key)).toMatchObject({
    version: 2,
    healedBy: "fake-healer",
    approvedBy: "local",
    approvedAt: expect.any(Number),
  });
  expect(await cache.pending(draft.key)).toEqual([]);
});

it("rescans newly registered secrets before approval without changing the pending file", async () => {
  const { root } = await fixture();
  const redactor = new SecretRedactor();
  const cache = new FileReplayCache(root, redactor);
  await cache.append(draft);
  await cache.append({
    ...draft,
    postconditions: [{ type: "web.visible", text: "fake-late-secret" }],
    approval: "pending",
    healing: { sourceVersion: 1, mode: "review" },
  });
  redactor.add(["fake-late-secret"]);
  const file = join(root, "cache", `${replayCacheKey(draft.key)}.json`);
  const before = await readFile(file, "utf8");
  await expect(cache.approve(`${replayCacheKey(draft.key)}:2`)).rejects.toThrow(/private/i);
  expect(await readFile(file, "utf8")).toBe(before);
});
it("rejects stale approval after a newer replacement and isolates target reviews", async () => {
  const { cache } = await fixture();
  await cache.append(draft);
  await cache.append({
    ...draft,
    healing: { sourceVersion: 1, mode: "review" },
    approval: "pending",
  });
  expect(await cache.pending({ ...draft.key, targetOriginHash: "d".repeat(64) })).toEqual([]);
  await expect(cache.append(draft)).rejects.toThrow(/pending/);
  await cache.approve(`${replayCacheKey(draft.key)}:2`);
  await cache.append(draft);
  await expect(cache.approve(`${replayCacheKey(draft.key)}:2`)).rejects.toThrow(/superseded/);
  expect((await cache.latest(draft.key))?.version).toBe(3);
});

it("rescans pending contents under the approval lock and preserves the active version on rejection", async () => {
  const { root, cache } = await fixture();
  await cache.append(draft);
  await cache.append({
    ...draft,
    approval: "pending",
    healing: { sourceVersion: 1, mode: "review" },
  });
  const entries = await cache.history(draft.key);
  entries[1].commands[0].args.value = "[redacted]";
  await writeFile(
    join(root, "cache", `${replayCacheKey(draft.key)}.json`),
    JSON.stringify(entries)
  );
  await expect(cache.approve(`${replayCacheKey(draft.key)}:2`)).rejects.toThrow(/private/i);
  expect((await cache.latest(draft.key))?.version).toBe(1);
  expect((await cache.pending(draft.key))[0].approval).toBe("pending");
});

it("rejects a pending replacement atomically, retains history and allows healing the restored source", async () => {
  const { root, cache } = await fixture();
  await cache.append(draft);
  const pending = await cache.append({
    ...draft,
    approval: "pending",
    healing: { sourceVersion: 1, mode: "review" },
  });
  const id = `${replayCacheKey(draft.key)}:${pending.version}`;
  const results = await Promise.allSettled([
    cache.reject(id),
    new FileReplayCache(root).reject(id),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(await cache.pending()).toEqual([]);
  expect((await cache.latest(draft.key))?.version).toBe(1);
  expect((await cache.history(draft.key))[1]).toMatchObject({
    version: 2,
    approval: "rejected",
    rejectedBy: "local",
    rejectedAt: expect.any(Number),
  });
  await expect(cache.approve(id)).rejects.toThrow(/pending/);
  expect(
    (await cache.append({ ...draft, healing: { sourceVersion: 1, mode: "auto" } })).version
  ).toBe(3);
  await expect(cache.reject(id)).rejects.toThrow(/superseded/);
});
