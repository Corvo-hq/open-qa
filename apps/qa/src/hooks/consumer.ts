import { readFileSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { tsImport } from "tsx/esm/api";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { HookRegistry, type HookRegistryFactory, type HookRegistryOptions } from "./registry.ts";

export class ConsumerRegistryError extends Error {}

const schema = z.strictObject({
  module: z.string().regex(/^\.\/[\w./-]+\.ts$/),
  exportName: z.string().regex(/^[a-zA-Z_$][\w$]*$/),
  publicEnv: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).default([]),
  hooks: z.array(z.string().regex(/^[a-zA-Z][\w-]*\.[a-zA-Z_$][\w$-]*$/)),
});

export async function consumerManifest(root: string) {
  return readConsumerManifest(root);
}

// Static metadata is available during synchronous engine assembly; never imports consumer code.
export function readConsumerManifest(root: string) {
  let content: string;
  let directory: string;
  try {
    const canonicalRoot = realpathSync(root);
    directory = realpathSync(join(root, "hooks"));
    const manifestFile = realpathSync(join(directory, "registry.json"));
    assertInside(canonicalRoot, directory);
    assertInside(directory, manifestFile);
    content = readFileSync(manifestFile, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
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
    file = realpathSync(join(directory, manifest.module));
  } catch {
    throw new ConsumerRegistryError("Cannot read consumer registry module");
  }
  assertInside(directory, file);
  return { ...manifest, file };
}

export async function loadConsumerRegistry(
  root: string,
  options: HookRegistryOptions = {}
): Promise<HookRegistry> {
  const manifest = await consumerManifest(root);
  if (!manifest) return new HookRegistry();
  let registry: HookRegistry;
  try {
    const tsconfig = join(root, "tsconfig.json");
    const hasConfig = await stat(tsconfig).then(
      () => true,
      () => false
    );
    const module = (await tsImport(pathToFileURL(manifest.file).href, {
      parentURL: import.meta.url,
      tsconfig: hasConfig ? tsconfig : false,
    })) as Record<string, unknown>;
    const factory = module[manifest.exportName];
    if (typeof factory !== "function") throw new ConsumerRegistryError();
    registry = (factory as HookRegistryFactory)(options);
    if (
      !registry ||
      typeof registry.get !== "function" ||
      typeof registry.names !== "function" ||
      !registry.services
    )
      throw new ConsumerRegistryError();
  } catch (error) {
    if (process.env.OPEN_QA_DEBUG === "1")
      console.error("Consumer hook registry initialization failed:", error);
    const duplicate =
      error instanceof Error &&
      /^Duplicate hook name: ([a-zA-Z][\w-]*\.[a-zA-Z_$][\w$-]*)$/.exec(error.message);
    if (duplicate && manifest.hooks.includes(duplicate[1]!))
      throw new ConsumerRegistryError(`Duplicate hook name: ${duplicate[1]}`);
    throw new ConsumerRegistryError("Cannot initialize consumer hook registry");
  }
  if (
    registry.names().length !== manifest.hooks.length ||
    manifest.hooks.some((name) => !registry.get(name))
  )
    throw new ConsumerRegistryError("Consumer hook registry does not match its manifest");
  return registry;
}

function assertInside(parent: string, child: string): void {
  const path = relative(parent, child);
  if (path === ".." || path.startsWith("../") || isAbsolute(path))
    throw new ConsumerRegistryError("Consumer registry must be inside the hooks directory");
}
