import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const placeholders = {
  previewModeId: "__OPEN_QA_PREVIEW_ID__",
  previewModeSigningKey: "__OPEN_QA_PREVIEW_SIGNING__",
  previewModeEncryptionKey: "__OPEN_QA_PREVIEW_ENCRYPTION__",
  encryptionKey: "__OPEN_QA_ACTIONS_ENCRYPTION__",
};
async function files(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...(await files(file)));
    else if (entry.isFile()) result.push(file);
  }
  return result;
}
async function substitute(inputs, replacements) {
  const counts = new Map([...replacements.keys()].map((value) => [value, 0]));
  for (const file of inputs) {
    const bytes = await readFile(file);
    if (![...replacements.keys()].some((value) => bytes.includes(value))) continue;
    let text = bytes.toString("utf8");
    assert(Buffer.from(text).equals(bytes), "Key found in unsupported binary build asset");
    for (const [before, after] of replacements) {
      counts.set(before, counts.get(before) + text.split(before).length - 1);
      text = text.replaceAll(before, after);
    }
    await writeFile(file, text);
  }
  assert(
    [...counts.values()].every((count) => count > 0),
    "Missing expected Studio key references"
  );
}
export async function stripBuildKeys(nextRoot) {
  await rm(path.join(nextRoot, "cache"), { recursive: true, force: true });
  const inputs = await files(nextRoot);
  const replacements = new Map();
  const fields = new Set();
  for (const file of inputs) {
    if (!/\/(?:prerender-manifest|server-reference-manifest)\.json$/.test(file)) continue;
    const manifest = JSON.parse(await readFile(file, "utf8"));
    const values = file.endsWith("prerender-manifest.json") ? manifest.preview : manifest;
    for (const [field, placeholder] of Object.entries(placeholders)) {
      const value = values?.[field];
      if (value === undefined) continue;
      assert(typeof value === "string" && value.length >= 16, "Invalid Studio build key shape");
      replacements.set(value, placeholder);
      fields.add(field);
    }
  }
  assert.equal(fields.size, Object.keys(placeholders).length, "Missing Studio key manifests");
  await substitute(inputs, replacements);
}
export async function hydrateRuntimeKeys(runtimeRoot) {
  const replacements = new Map(
    Object.entries(placeholders).map(([field, placeholder]) => [
      placeholder,
      randomBytes(field === "previewModeId" ? 16 : 32).toString(
        field === "encryptionKey" ? "base64" : "hex"
      ),
    ])
  );
  await substitute(await files(runtimeRoot), replacements);
}
