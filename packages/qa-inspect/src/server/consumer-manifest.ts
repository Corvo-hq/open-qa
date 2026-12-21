import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { hasCode } from "./files";

export class ConsumerRegistryError extends Error {}

const MANIFEST_BYTES = 1024 * 1024;
const schema = z.strictObject({
  module: z.string().regex(/^\.\/[\w./-]+\.ts$/),
  exportName: z.string().regex(/^[a-zA-Z_$][\w$]*$/),
  publicEnv: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).default([]),
  hooks: z.array(z.string().regex(/^[a-zA-Z][\w-]*\.[a-zA-Z_$][\w$-]*$/)),
});
export type ConsumerManifest = z.infer<typeof schema> & {
  /** The resolved registry module. Reading the manifest never imports it. */
  file: string;
};

/**
 * The one reading of `hooks/registry.json`, shared by the CLI and Studio so that both agree on
 * which variables a consumer declared public. It is synchronous because engine assembly is.
 * Undefined means the consumer has no registry; anything invalid throws.
 */
export function readConsumerManifest(root: string): ConsumerManifest | undefined {
  let content: string;
  let directory: string;
  try {
    const canonicalRoot = realpathSync(root);
    directory = realpathSync(join(root, "hooks"));
    const manifestFile = realpathSync(join(root, "hooks", "registry.json"));
    assertInside(canonicalRoot, directory);
    assertInside(directory, manifestFile);
    content = readManifestFile(manifestFile);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    if (error instanceof ConsumerRegistryError) throw error;
    throw new ConsumerRegistryError("Cannot read consumer hook registry");
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new ConsumerRegistryError("Invalid consumer hook registry");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ConsumerRegistryError("Invalid consumer hook registry");
  const manifest = parsed.data;
  const names = new Set<string>();
  for (const name of manifest.hooks) {
    if (names.has(name)) throw new ConsumerRegistryError(`Duplicate hook name: ${name}`);
    names.add(name);
  }
  let file: string;
  try {
    file = realpathSync(join(root, "hooks", manifest.module));
  } catch {
    throw new ConsumerRegistryError("Cannot read consumer registry module");
  }
  assertInside(directory, file);
  return { ...manifest, file };
}

/** A FIFO or an endless device must not hang the server that reads it. */
function readManifestFile(file: string): string {
  const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MANIFEST_BYTES)
      throw new ConsumerRegistryError("Cannot read consumer hook registry");
    return readFileSync(descriptor, "utf8");
  } finally {
    closeSync(descriptor);
  }
}
function assertInside(parent: string, child: string): void {
  const path = relative(parent, child);
  if (path === ".." || path.startsWith("../") || isAbsolute(path))
    throw new ConsumerRegistryError("Consumer registry must be inside the hooks directory");
}
