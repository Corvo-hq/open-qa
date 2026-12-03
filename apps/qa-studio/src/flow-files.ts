import { opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { flowSchema, mergeFlowDefaults, suiteSchema, type QaConfig } from "@corvo/qa-engine";
import { parseYamlSource, parseTypeScriptSource } from "@corvo/qa-inspect/server";
import { assertDirectory, readSafeFile } from "./files.mjs";
const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
export async function flowFiles(root: string) {
  const files: string[] = [];
  let scanned = 0;
  const walk = async (directory = "", depth = 0): Promise<void> => {
    if (depth > 12) throw new Error("Catalog depth limit reached");
    for await (const entry of await opendir(await assertDirectory(root, directory))) {
      if (++scanned > 2000) throw new Error("Catalog scan limit reached");
      if (
        entry.name.startsWith(".") ||
        (directory === "" &&
          ["runs", "node_modules", "recordings", "artifacts"].includes(entry.name))
      )
        continue;
      const relative = join(directory, entry.name);
      if (entry.isDirectory()) await walk(relative, depth + 1);
      else if (/\.flow\.(yaml|ts)$/.test(entry.name)) files.push(relative);
    }
  };
  await walk();
  return files;
}
export async function loadFlowFile(root: string, file: string, config: QaConfig) {
  const content = await readSafeFile(root, file, 262144);
  const value = (/\.ts$/.test(file) ? parseTypeScriptSource : parseYamlSource)(file, content).value;
  let suiteValue: unknown = {};
  let suiteContent: string | undefined;
  let suiteSource: string | undefined;
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    const candidate = join(directory, "_suite.yaml");
    try {
      const bytes: string = await readSafeFile(root, candidate);
      suiteContent = bytes;
      suiteValue = suiteSchema.parse(parseYamlSource(candidate, bytes).value);
      suiteSource = candidate;
      break;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (directory === ".") break;
  }
  const flow = flowSchema.parse(mergeFlowDefaults(config.defaults ?? {}, suiteValue, value));
  return { content, value, flow, suiteContent, suiteSource, suiteValue };
}
