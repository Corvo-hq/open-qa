import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ProviderRegistry } from "./providers";

/** Only deployment configuration is allowed to select executable modules. */
export async function loadProviderRegistry<Stage = unknown>(
  configuration = process.env.OPEN_QA_PROVIDER_MODULES
): Promise<ProviderRegistry<Stage>> {
  const registry = new ProviderRegistry<Stage>();
  if (!configuration) return registry;
  let modules;
  try {
    modules = z.array(z.string().min(1)).max(32).parse(JSON.parse(configuration));
  } catch {
    throw new Error("Invalid OPEN_QA_PROVIDER_MODULES");
  }
  for (const module of modules) {
    if (!isAbsolute(module)) throw new Error("Provider module paths must be absolute");
    let descriptor;
    try {
      // Deployment paths are intentionally outside the static workspace import graph.
      // eslint-disable-next-line no-restricted-syntax
      descriptor = (await import(pathToFileURL(module).href)).default;
    } catch (cause) {
      throw new Error(`Could not load open-qa provider module ${module}`, { cause });
    }
    registry.register(descriptor);
  }
  return registry;
}
