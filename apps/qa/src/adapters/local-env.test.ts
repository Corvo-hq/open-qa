import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readLocalEnv } from "./local-env.ts";

const roots: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-env-"));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("distinguishes missing and invalid files and reports their actual path", async () => {
  const root = await fixture();
  const file = join(root, ".env.local");
  await expect(readLocalEnv(root)).rejects.toThrow(`Cannot read ${file}; create`);
  await mkdir(file);
  await expect(readLocalEnv(root)).rejects.toThrow("regular local QA environment file");
});

it.skipIf(process.platform === "win32")(
  "rejects shared permissions without exposing file contents",
  async () => {
    const root = await fixture();
    const file = join(root, ".env.local");
    await writeFile(file, "QA_TOKEN=fake-secret", { mode: 0o644 });
    await chmod(file, 0o644);
    await expect(readLocalEnv(root)).rejects.toThrow("chmod 600");
    await chmod(file, 0o600);
    const previous = process.env.QA_TOKEN;
    expect(await readLocalEnv(root)).toEqual({ QA_TOKEN: "fake-secret" });
    expect(process.env.QA_TOKEN).toBe(previous);
  }
);
