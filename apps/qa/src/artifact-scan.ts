import { createHash } from "node:crypto";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { SecretRedactor } from "@corvo/qa-engine";
import { z } from "zod";
import { assertDirectory, noFollowRead, runDirectory } from "./adapters/local-files";

export const artifactScanSchema = z.object({
  status: z.enum(["passed", "secret-leak"]),
  files: z.record(z.string(), z.string()),
  findings: z.array(
    z.object({ file: z.string(), reason: z.enum(["known-secret", "unscannable"]) })
  ),
});
export type ArtifactScan = z.infer<typeof artifactScanSchema>;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_TOTAL = 256 * 1024 * 1024;

/** A fail-closed publication check, including unreferenced files and decoded rrweb chunks.
 * Keep the registry in memory: receipts contain hashes and safe diagnostics, never secrets.
 */
export async function scanRunArtifacts(
  root: string,
  runId: string,
  redactor: SecretRedactor
): Promise<ArtifactScan> {
  const result: ArtifactScan = { status: "passed", files: {}, findings: [] };
  const directory = runDirectory(root, runId);
  const groups = new Map<string, string>();
  const window = redactor.values().reduce((max, secret) => Math.max(max, secret.length * 12), 0);
  let groupedCharacters = 0;
  let total = 0;
  let count = 0;
  function fail(file: string, reason: "known-secret" | "unscannable") {
    result.status = "secret-leak";
    const safe = redactor.text(file);
    if (
      result.findings.length < 100 &&
      !result.findings.some((finding) => finding.file === safe && finding.reason === reason)
    )
      result.findings.push({ file: safe, reason });
  }
  function inspect(text: string, file: string) {
    if (redactor.contains(text)) fail(file, "known-secret");
    // Decode maximal tokens, including Basic credentials and base64 embedded in
    // plain logs. Encoding user:secret shifts the secret's base64 alignment.
    for (const match of text.matchAll(/[a-zA-Z0-9+/_-]{8,}={0,2}/g)) {
      if (match[0].replace(/=+$/, "").length % 4 === 1) continue;
      if (redactor.contains(Buffer.from(match[0], "base64").toString("utf8")))
        fail(file, "known-secret");
    }
  }
  function strings(value: unknown, file: string, key = "", depth = 0) {
    if (depth > 128) throw new Error("Artifact nesting limit");
    if (typeof value === "string") {
      inspect(value, file);
      // Recover values split between consecutive DOM/text updates or agent deltas.
      // Keep only the suffix needed for a match; unrelated field joins can fail conservatively.
      const previous = groups.get(key) ?? "";
      const joined = previous + value;
      inspect(joined, file);
      if (window) {
        if (groups.size >= 10000 && !groups.has(key)) throw new Error("Artifact field limit");
        const suffix = joined.slice(-window);
        groupedCharacters += suffix.length - previous.length;
        if (groupedCharacters > MAX_TOTAL / 2) throw new Error("Artifact field byte limit");
        groups.set(key, suffix);
      }
      // Offline reports embed cached resources as data URLs.
      const data = /^data:[^,]*;base64,([a-zA-Z0-9+/=_-]+)$/.exec(value);
      if (data) inspect(Buffer.from(data[1]!, "base64").toString("utf8"), file);
      else if (value.length >= 8 && /^[a-zA-Z0-9+/_-]+={0,2}$/.test(value))
        inspect(Buffer.from(value, "base64").toString("utf8"), file);
    } else if (Array.isArray(value)) {
      for (const child of value) strings(child, file, key, depth + 1);
    } else if (value && typeof value === "object") {
      const resource = value as Record<string, unknown>;
      if (
        typeof resource.mime === "string" &&
        resource.css === false &&
        typeof resource.content === "string"
      )
        inspect(Buffer.from(resource.content, "base64").toString("utf8"), file);
      for (const [name, child] of Object.entries(value)) {
        inspect(name, file);
        strings(child, file, name, depth + 1);
      }
    }
  }
  function contents(data: Buffer, file: string) {
    groups.clear();
    groupedCharacters = 0;
    if (data[0] === 0x50 && data[1] === 0x4b) throw new Error("Unsupported archive");
    if (data[0] === 0x1f && data[1] === 0x8b)
      data = gunzipSync(data, { maxOutputLength: MAX_FILE });
    total += data.length;
    if (total > MAX_TOTAL) throw new Error("Artifact scan byte limit");
    const text = data.toString("utf8");
    inspect(text, file);
    const payload = /<script id="report-data" type="application\/json">([\s\S]*?)<\/script>/.exec(
      text
    )?.[1];
    if (payload !== undefined) strings(JSON.parse(payload), file);
    else if (/\.(json|ndjson)(\.gz)?$/i.test(file)) {
      if (/\.ndjson(\.gz)?$/i.test(file)) {
        for (const line of text.split("\n")) if (line.trim()) strings(JSON.parse(line), file);
      } else strings(JSON.parse(text), file);
    }
  }
  async function walk(relative: string) {
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      if (++count > 10000) throw new Error("Artifact scan file limit");
      if (redactor.contains(file)) fail(file, "known-secret");
      const path = join(directory, file);
      if (entry.isDirectory()) {
        await assertDirectory(path);
        await walk(file);
        continue;
      }
      try {
        if (!entry.isFile() || (await lstat(path)).isSymbolicLink())
          throw new Error("Non-regular artifact");
        const handle = await open(path, noFollowRead);
        let data: Buffer;
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size > MAX_FILE || total + info.size > MAX_TOTAL)
            throw new Error("Artifact scan byte limit");
          data = await handle.readFile();
          if (data.length > MAX_FILE) throw new Error("Artifact scan byte limit");
        } finally {
          await handle.close();
        }
        contents(data, file);
        // run.json is the receipt commit point and changes when the receipt is saved.
        if (file !== "run.json")
          Object.defineProperty(result.files, file, {
            value: createHash("sha256").update(data).digest("hex"),
            enumerable: true,
          });
      } catch {
        fail(file, "unscannable");
      }
    }
  }
  try {
    await assertDirectory(root);
    await assertDirectory(join(root, "runs"));
    await assertDirectory(directory);
    await walk("");
  } catch {
    fail(".", "unscannable");
  }
  if (result.status !== "passed") result.files = {};
  return result;
}
