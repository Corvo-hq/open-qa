import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export async function sanitizeStandalone(root, source, names = new Map()) {
  const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const buildPath = new RegExp(`(?<![\\w.@+-])${escaped}(?![\\w.@+-])`, "g");
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".env") || ["fixtures", "testbed"].includes(entry.name))
        throw new Error("Forbidden file in Studio standalone archive");
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) {
        const bytes = await readFile(file);
        if (bytes.includes(0)) {
          if (bytes.includes(source)) throw new Error("Build path in binary Studio asset");
          continue;
        }
        const before = bytes.toString("utf8");
        let after = before.replaceAll(buildPath, ".");
        for (const [from, to] of names) after = after.replaceAll(from, to);
        if (after !== before) await writeFile(file, after);
      }
    }
  }
  await visit(root);
}
