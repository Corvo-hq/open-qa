import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Artifact } from "@corvo/qa-engine/protocol";
import { StageError } from "./drivers";
import { sha256, writeAtomic } from "./replay-files";

async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
// Existing ancestors may be platform aliases (for example /tmp on macOS).
// Canonicalize them before checking overlap; reject links inside the export root.
async function canonical(path: string): Promise<string> {
  if (await stat(path)) return realpath(path);
  return join(await canonical(dirname(path)), path.slice(dirname(path).length + 1));
}
async function safeDirectory(path: string, root: string) {
  if (path !== root) await safeDirectory(dirname(path), root);
  const info = await stat(path);
  if (info && (!info.isDirectory() || info.isSymbolicLink()))
    throw new StageError(
      400,
      "unsafe_destination",
      "Artifact directories must not contain symbolic links"
    );
  if (!info) await mkdir(path, { recursive: path === root, mode: 0o700 });
}
export async function flushReplayArtifacts(
  source: string,
  destination: string
): Promise<Artifact[]> {
  if ((await stat(resolve(destination)))?.isSymbolicLink())
    throw new StageError(
      400,
      "unsafe_destination",
      "Artifact destination must not be a symbolic link"
    );
  const from = await canonical(resolve(source)),
    to = await canonical(resolve(destination));
  if (from !== to && (to.startsWith(`${from}${sep}`) || from.startsWith(`${to}${sep}`)))
    throw new StageError(
      400,
      "unsafe_destination",
      "Artifact destination must not overlap the stage directory"
    );
  if (await stat(join(to, "run.json")))
    throw new StageError(
      400,
      "reserved_destination",
      "Flush artifacts into the run's stage subdirectory"
    );
  await safeDirectory(to, to);
  const files: string[] = [];
  async function collect(path: string) {
    const info = await stat(path);
    if (!info) return;
    if (info.isSymbolicLink())
      throw new StageError(400, "unsafe_artifact", "Artifact symbolic links are not allowed");
    if (info.isDirectory()) {
      for (const entry of await readdir(path)) await collect(join(path, entry));
    } else if (info.isFile()) {
      if (!path.endsWith(".tmp")) files.push(path);
    } else throw new StageError(400, "unsafe_artifact", "Unsupported artifact file");
  }
  // Never recursively export stage configuration, authentication files or host data.
  for (const name of ["manifest.json", "events.ndjson", "views", "assets", "shots", "evidence"])
    await collect(join(from, name));
  const artifacts: Artifact[] = [];
  for (const path of files.sort()) {
    const name = relative(from, path).split(sep).join("/");
    const target = join(to, name);
    const data = await readFile(path);
    await safeDirectory(dirname(target), to);
    if (from !== to) {
      const existing = await stat(target);
      if (existing) {
        if (!existing.isFile() || existing.isSymbolicLink())
          throw new StageError(
            409,
            "artifact_exists",
            "Artifact destination is not a regular file"
          );
        const previous = await readFile(target);
        if (sha256(previous) !== sha256(data)) {
          if (name !== "events.ndjson" || !data.subarray(0, previous.length).equals(previous))
            throw new StageError(
              409,
              "artifact_exists",
              "Artifact destination already contains different data"
            );
          writeAtomic(target, data);
        }
      } else await writeFile(target, data, { flag: "wx", mode: 0o600 });
    }
    artifacts.push({
      path: name,
      bytes: data.length,
      contentType: name.endsWith(".gz")
        ? "application/gzip"
        : name.endsWith(".png")
          ? "image/png"
          : name.endsWith(".ndjson")
            ? "application/x-ndjson"
            : name.endsWith(".json")
              ? "application/json"
              : "application/octet-stream",
    });
  }
  return artifacts;
}
