import type { ProviderReference, ProviderRegistry } from "@corvo/qa-engine";
import type { OpenViewRequest, OpenViewResponse } from "@corvo/qa-engine/protocol";
import type { DriverContext, StageDrivers } from "./drivers";
import type { SurfaceAdapter } from "./surface-adapter";

export interface ProviderSurfaceAdapter extends SurfaceAdapter {
  views: NonNullable<SurfaceAdapter["views"]>;
  openView(
    request: Extract<OpenViewRequest, { type: "provider" }>,
    context: DriverContext
  ): Promise<OpenViewResponse>;
  closeView: NonNullable<StageDrivers["closeView"]>;
}

/** Runs in the stage process. The input contains only resolved API identities. */
export type StageProvider = (
  capabilities: readonly ProviderReference[]
) => readonly (SurfaceAdapter | ProviderSurfaceAdapter)[];

export function createProviderAdapters(
  registry: ProviderRegistry<StageProvider>,
  references: readonly ProviderReference[]
) {
  const groups = new Map<string, ProviderReference[]>();
  for (const reference of references) {
    registry.module(reference);
    if (reference.provider === "open-qa" || reference.kind === "access") continue;
    const group = groups.get(reference.provider) ?? [];
    group.push(reference);
    groups.set(reference.provider, group);
  }
  const surfaces = new Map<string, ProviderSurfaceAdapter>();
  const tools: SurfaceAdapter[] = [];
  for (const references of groups.values()) {
    const module = registry.module(references[0]);
    const adapters = module.stage!(references);
    for (const reference of references) {
      const matches = adapters.filter((adapter) => adapter.name === reference.id);
      if (matches.length !== 1) throw new Error(`Expected one stage adapter for ${reference.id}`);
      const adapter = matches[0];
      const actual = adapter.tools.map((tool) => tool.name).sort();
      if (reference.kind === "access") continue;
      const declared = [...registry.commandsFor(reference.kind, reference.id)].sort();
      if (JSON.stringify(actual) !== JSON.stringify(declared))
        throw new Error(`Stage commands differ from the provider declaration for ${reference.id}`);
      if (reference.kind === "surface") {
        if (
          !("openView" in adapter) ||
          typeof adapter.openView !== "function" ||
          !adapter.views ||
          !("closeView" in adapter) ||
          typeof adapter.closeView !== "function"
        )
          throw new Error(`Missing view driver for ${reference.id}`);
        surfaces.set(reference.id, adapter as ProviderSurfaceAdapter);
      } else {
        if (adapter.views || adapter.tools.some((tool) => tool.scope !== "actor"))
          throw new Error(`Tool group ${reference.id} must use actor-scoped commands`);
        tools.push(adapter);
      }
    }
  }
  return { surfaces, tools };
}
