import { open } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, it, expect } from "vitest";
import { saveModelConfig, modelSummary } from "./model-config";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
it("rotates one key atomically with mode 0600 and preserves comments and multiline entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-model-"));
  roots.push(root);
  const file = join(root, ".env"),
    before = '# Keep\r\nOTHER="line\r\nOPENAI_API_KEY=inside"\r\n';
  await writeFile(file, before + "export OPENAI_API_KEY=old # comment\r\n");
  const inode = (await stat(file)).ino;
  const key = "sk-proj-only-synthetic-fixture";
  const saved = await saveModelConfig(root, {
    provider: "openai",
    auth: "api-key",
    model: "custom",
    key,
  });
  expect(saved.masks.openai).toBe("…ture");
  expect(JSON.stringify(saved)).not.toContain(key);
  expect(await readFile(file, "utf8")).toContain(
    before + "export OPENAI_API_KEY=" + key + " # comment\r\n"
  );
  expect((await stat(file)).ino).not.toBe(inode);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  await saveModelConfig(root, { provider: "openai", auth: "subscription" });
  expect((await modelSummary(root)).masks.openai).toBe("…ture");
});
it("refuses a linked .env", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-linked-"));
  roots.push(root);
  await writeFile(join(root, "original"), "unchanged");
  await symlink(join(root, "original"), join(root, ".env"));
  await expect(
    saveModelConfig(root, { provider: "openai", auth: "subscription" })
  ).rejects.toThrow();
  expect(await readFile(join(root, "original"), "utf8")).toBe("unchanged");
});

it("rejects concurrent writers and recovers the abandoned temp file after the lock owner closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-model-lock-"));
  roots.push(root);
  const file = join(root, ".env"),
    temp = file + ".open-qa.pending";
  await writeFile(temp, "synthetic interrupted write", { mode: 0o600 });
  const lock = await open(root, "r");
  try {
    const child = spawn("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd] });
    expect((await once(child, "exit"))[0]).toBe(0);
    await expect(
      saveModelConfig(root, { provider: "openai", auth: "subscription" })
    ).rejects.toMatchObject({ status: 409 });
    expect(await readFile(temp, "utf8")).toBe("synthetic interrupted write");
  } finally {
    await lock.close();
  }
  await saveModelConfig(root, { provider: "openai", auth: "subscription" });
  await expect(stat(temp)).rejects.toMatchObject({ code: "ENOENT" });
});
