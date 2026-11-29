import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

export class HookResolutionError extends Error {}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

export async function resolveHook(
  root: string,
  name: string
): Promise<{ file: string; exportName: string }> {
  const match = /^([a-zA-Z][a-zA-Z0-9_-]*)\.([a-zA-Z_$][\w$]*)$/.exec(name);
  if (!match) throw new HookResolutionError(`Invalid hook name: ${name}`);
  const canonicalRoot = await realpath(root);
  let directory: string;
  let file: string;
  try {
    directory = await realpath(join(canonicalRoot, "hooks"));
    file = await realpath(join(directory, `${match[1]}.ts`));
  } catch {
    throw new HookResolutionError(`Unknown hook: ${name}`);
  }
  if (!inside(canonicalRoot, directory) || !inside(directory, file))
    throw new HookResolutionError(`Hook file is outside the hooks directory: ${name}`);
  return { file, exportName: match[2] };
}
