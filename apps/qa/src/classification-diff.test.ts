import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { SecretRedactor } from "@corvo/qa-engine";
import { afterEach, expect, it } from "vitest";
import { safeClassificationSource, scopedClassificationDiff } from "./classification-diff";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
it.each([
  "../src/page.ts",
  "/src/page.ts",
  "src/*.ts",
  "src/**",
  ":(glob)**",
  "src/./page.ts",
  "src//page.ts",
  "src\\page.ts",
  ".env",
  "src/.env.ts",
  "ops/credentials.json",
  "src/config.ts",
  "src/private-key.ts",
  "src/settings.ts",
  "src/auth.ts",
  "src/secret.ts",
  "src/fixture.ts",
  "src/fixtures/page.ts",
  "src/page.ts\n",
  "src/data.json",
])("rejects unsafe or non-source scope %s", (file) => {
  expect(safeClassificationSource(file)).toBe(false);
});

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "qa-diff-"));
  roots.push(root);
  const execute = promisify(execFile);
  const git = async (...args: string[]) =>
    (await execute("git", args, { cwd: root })).stdout.trim();
  const commit = async () => {
    await git("add", ".");
    await git(
      "-c",
      "user.name=QA Test",
      "-c",
      "user.email=qa@example.test",
      "commit",
      "--quiet",
      "-m",
      "Fixture"
    );
    return git("rev-parse", "HEAD");
  };
  await git("init", "--quiet");
  await mkdir(join(root, "src"));
  await mkdir(join(root, ".qa"));
  await writeFile(join(root, "src/page.ts"), 'export const heading = "Previous";\n');
  await symlink("page.ts", join(root, "src/link.ts"));
  const baseline = await commit();
  return { root, baseline, commit };
}

it.each([
  'const password = "fake-short-value";',
  'const apiKey =\n "fake-short-value";',
  'const data = "-----BEGIN RSA PRIVATE KEY-----";',
  'const value = "fakeopaque0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";',
  'const url = "https://service.example.org/?access=fake";',
  'const url = "https://user:fake@service.example.org/";',
  'const binary = "\x00";',
])("does not forward suspect content from an explicitly scoped source: %s", async (content) => {
  const repo = await repository();
  await writeFile(join(repo.root, "src/page.ts"), content);
  const current = await repo.commit();
  expect(
    await scopedClassificationDiff({
      ...repo,
      current,
      sourceFiles: ["src/page.ts"],
      redactor: new SecretRedactor(),
    })
  ).toBeNull();
});

it("uses literal repo-root paths from a nested QA root and rejects symlinks or absent scope", async () => {
  const repo = await repository();
  await writeFile(join(repo.root, "src/page.ts"), 'export const heading = "Changed";\n');
  const current = await repo.commit();
  const options = {
    ...repo,
    root: join(repo.root, ".qa"),
    current,
    redactor: new SecretRedactor(),
  };
  expect(await scopedClassificationDiff({ ...options, sourceFiles: ["src/page.ts"] })).toContain(
    "Changed"
  );
  expect(await scopedClassificationDiff({ ...options, sourceFiles: ["src/link.ts"] })).toBeNull();
  expect(
    await scopedClassificationDiff({ ...options, sourceFiles: ["src/missing.ts"] })
  ).toBeNull();
  expect(await scopedClassificationDiff(options)).toBeNull();
});
