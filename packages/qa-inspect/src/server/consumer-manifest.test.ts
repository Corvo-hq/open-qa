import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ConsumerRegistryError, readConsumerManifest } from "./consumer-manifest";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const valid = {
  module: "./registry.ts",
  exportName: "createRegistry",
  publicEnv: ["QA_SENDER_NAME"],
  hooks: ["fixture.seed"],
};
async function consumer(manifest?: string) {
  const root = await mkdtemp(join(tmpdir(), "consumer-manifest-"));
  roots.push(root);
  await mkdir(join(root, "hooks"));
  await writeFile(join(root, "hooks", "registry.ts"), 'throw new Error("must not be imported");');
  if (manifest !== undefined) await writeFile(join(root, "hooks", "registry.json"), manifest);
  return root;
}

it("reads a valid manifest without importing its module", async () => {
  const root = await consumer(JSON.stringify(valid));
  expect(readConsumerManifest(root)).toMatchObject({
    ...valid,
    file: expect.stringMatching(/hooks\/registry\.ts$/),
  });
  // Nothing is public unless it is declared.
  const quiet = await consumer(JSON.stringify({ ...valid, publicEnv: undefined }));
  expect(readConsumerManifest(quiet)!.publicEnv).toEqual([]);
  expect(readConsumerManifest(await consumer())).toBeUndefined();
});

it.each([
  ["no exportName", { ...valid, exportName: undefined }],
  ["no hooks", { ...valid, hooks: undefined }],
  ["a lower-case variable", { ...valid, publicEnv: ["qa_sender"] }],
  ["a module outside hooks", { ...valid, module: "../registry.ts" }],
  ["a duplicate hook", { ...valid, hooks: ["fixture.seed", "fixture.seed"] }],
  ["an unknown field", { ...valid, extra: true }],
])("refuses a manifest with %s", async (_, value) => {
  const root = await consumer(JSON.stringify(value));
  expect(() => readConsumerManifest(root)).toThrow(ConsumerRegistryError);
});

it("refuses a manifest that is oversized, linked from outside or not a file", async () => {
  const large = await consumer(JSON.stringify(valid) + " ".repeat(1024 * 1024));
  expect(() => readConsumerManifest(large)).toThrow("Cannot read consumer hook registry");
  const linked = await consumer();
  const outside = await consumer(JSON.stringify(valid));
  await symlink(join(outside, "hooks", "registry.json"), join(linked, "hooks", "registry.json"));
  expect(() => readConsumerManifest(linked)).toThrow("inside the hooks directory");
});

it.skipIf(process.platform === "win32")("does not wait for a manifest that is a pipe", async () => {
  const root = await consumer();
  execFileSync("mkfifo", [join(root, "hooks", "registry.json")]);
  expect(() => readConsumerManifest(root)).toThrow("Cannot read consumer hook registry");
});
