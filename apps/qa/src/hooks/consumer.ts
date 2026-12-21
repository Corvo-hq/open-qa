import { stat } from "node:fs/promises";
import { join } from "node:path";
import { tsImport } from "tsx/esm/api";
import { pathToFileURL } from "node:url";
import { ConsumerRegistryError, readConsumerManifest } from "@corvo/qa-inspect/server";
import { HookRegistry, type HookRegistryFactory, type HookRegistryOptions } from "./registry.ts";

export { ConsumerRegistryError, readConsumerManifest };

export async function consumerManifest(root: string) {
  return readConsumerManifest(root);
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
