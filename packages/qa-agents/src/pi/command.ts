import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const packageName = "@earendil-works/pi-coding-agent";
const manifestSchema = z.object({
  name: z.literal(packageName),
  bin: z.union([z.string(), z.object({ pi: z.string() })]),
});

export async function defaultPiCommand(
  resolveEntry = () => import.meta.resolve("@earendil-works/pi-coding-agent")
): Promise<string> {
  try {
    let directory = dirname(fileURLToPath(resolveEntry()));
    while (true) {
      try {
        const manifest = manifestSchema.safeParse(
          JSON.parse(await readFile(join(directory, "package.json"), "utf8"))
        );
        if (manifest.success) {
          const bin = manifest.data.bin;
          const entry = resolve(directory, typeof bin === "string" ? bin : bin.pi);
          if (!(await stat(entry)).isFile()) break;
          await access(entry, constants.X_OK);
          // Keep the selected entry, including any symlink alias, intact for spawning.
          return entry;
        }
      } catch {
        // Exported entry points can live several directories below the manifest.
      }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  } catch {
    // Standalone deployments without the package may supply Pi on PATH.
  }
  return "pi";
}
