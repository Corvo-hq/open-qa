import { z } from "zod";
import { systemToolNames } from "./protocol/systems";
import {
  discordToolNames,
  emailToolNames,
  pageToolNames,
  telegramToolNames,
} from "./protocol/tools";
import type { Verdict } from "./protocol/common";

export const PROVIDER_API_VERSION = 1;
export const providerIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const versionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/)
  .max(80);
export const providerReferenceSchema = z.strictObject({
  kind: z.enum(["surface", "tool", "access"]),
  id: providerIdSchema,
  provider: providerIdSchema,
  version: versionSchema,
});
export type ProviderReference = z.infer<typeof providerReferenceSchema>;
export type ProviderPlacement = "local-host" | "e2b";

export const notificationKindSchema = z.enum(["batch.completed", "flow.failed"]);
export type NotificationKind = z.infer<typeof notificationKindSchema>;
export interface NotificationEvent {
  version: 1;
  id: string;
  kind: NotificationKind;
  project: string;
  batch: string;
  flows: readonly {
    flow: string;
    run: string;
    verdict: Verdict;
    quarantined: boolean;
    links: { report?: string; replay?: string };
  }[];
}
export interface NotificationProvider {
  id: string;
  deliver(event: NotificationEvent, signal: AbortSignal): Promise<void>;
}

export type AccessPolicy = {
  id: string;
  /** Consumer-owned target names, never inferred from the URL. */
  targets: readonly string[];
  credentialKeys: readonly string[];
  /** Capture only these keys from the deployment and bind these headers to the exact target origin. */
  headers(credentials: Readonly<Record<string, string>>): Readonly<Record<string, string>>;
};
type StageCapability = {
  id: string;
  targets?: readonly string[];
  placements: readonly ProviderPlacement[];
  commands?: readonly string[];
};
type ToolCapability = StageCapability & { commands: readonly string[] };
export interface ProviderModule<Stage = unknown> {
  apiVersion: typeof PROVIDER_API_VERSION;
  id: string;
  version: string;
  surfaces?: readonly StageCapability[];
  tools?: readonly ToolCapability[];
  accessPolicies?: readonly AccessPolicy[];
  notifications?: readonly NotificationProvider[];
  stage?: Stage;
}

const builtinSurfaces = ["web", "telegram", "discord", "email", "testapp", "desktop"] as const;
export { builtinSurfaces as BUILTIN_SURFACES };
const builtin: ProviderModule = {
  apiVersion: 1,
  id: "open-qa",
  version: "1.0.0",
  surfaces: builtinSurfaces.map((id) => ({
    id,
    placements: id === "desktop" || id === "testapp" ? [] : ["local-host", "e2b"],
  })),
  tools: Object.entries(systemToolNames).map(([id, command]) => ({
    id,
    placements: ["local-host", "e2b"],
    commands: [command],
  })),
  accessPolicies: [
    {
      id: "cloudflare",
      targets: [],
      credentialKeys: ["QA_CF_ACCESS_CLIENT_ID", "QA_CF_ACCESS_CLIENT_SECRET"],
      headers: (credentials) => ({
        "cf-access-client-id": credentials.QA_CF_ACCESS_CLIENT_ID,
        "cf-access-client-secret": credentials.QA_CF_ACCESS_CLIENT_SECRET,
      }),
    },
  ],
};

type Capability = StageCapability | AccessPolicy;
type Entry<Stage> = { module: ProviderModule<Stage>; capability: Capability };

export class ProviderRegistry<Stage = unknown> {
  private readonly modules = new Map<string, ProviderModule<Stage>>();
  private readonly capabilities = {
    surface: new Map<string, Entry<Stage>>(),
    tool: new Map<string, Entry<Stage>>(),
    access: new Map<string, Entry<Stage>>(),
  };
  private readonly notifications = new Map<string, NotificationProvider>();
  private readonly commands = new Set<string>([
    ...pageToolNames,
    ...telegramToolNames,
    ...discordToolNames,
    ...emailToolNames,
  ]);

  constructor() {
    this.register(builtin as ProviderModule<Stage>);
  }

  register(module: ProviderModule<Stage>): this {
    if (!module || module.apiVersion !== PROVIDER_API_VERSION)
      throw new Error("Unsupported open-qa provider API version");
    providerIdSchema.parse(module.id);
    versionSchema.parse(module.version);
    if (this.modules.has(module.id)) throw new Error(`Duplicate provider: ${module.id}`);
    const entries = [
      ["surface", module.surfaces ?? []],
      ["tool", module.tools ?? []],
      ["access", module.accessPolicies ?? []],
    ] as const;
    const notifications = new Set<string>();
    const commands = new Set<string>();
    const stageIds = new Set<string>();
    for (const [kind, capabilities] of entries) {
      const ids = new Set<string>();
      for (const capability of capabilities) {
        providerIdSchema.parse(capability.id);
        if (kind === "access" && capability.id === "none")
          throw new Error("Reserved access policy ID: none");
        if (this.capabilities[kind].has(capability.id) || ids.has(capability.id))
          throw new Error(`Duplicate ${kind} capability: ${capability.id}`);
        ids.add(capability.id);
        if (capability.targets) z.array(z.string().min(1)).parse(capability.targets);
        if (kind !== "access") {
          if (!("placements" in capability))
            throw new Error(`Missing placements for ${kind} ${capability.id}`);
          if (stageIds.has(capability.id))
            throw new Error(`Duplicate stage adapter ID: ${capability.id}`);
          stageIds.add(capability.id);
          z.array(z.enum(["local-host", "e2b"])).parse(capability.placements);
          if (kind === "tool" && !capability.commands)
            throw new Error(`Missing commands for tool ${capability.id}`);
        }
        if ("commands" in capability && capability.commands) {
          for (const command of z
            .array(
              z
                .string()
                .regex(/^[a-z][a-z0-9-]*_[a-z0-9_-]+$/)
                .max(64)
            )
            .min(1)
            .parse(capability.commands)) {
            if (this.commands.has(command) || commands.has(command))
              throw new Error(`Duplicate tool command: ${command}`);
            commands.add(command);
          }
        }
        if (kind === "access") {
          if (!("headers" in capability))
            throw new Error(`Missing access adapter: ${capability.id}`);
          z.array(z.string().min(1)).parse(capability.targets);
          z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).parse(capability.credentialKeys);
          if (
            typeof capability.headers !== "function" ||
            (module.id !== builtin.id && !capability.targets.length)
          )
            throw new Error(`Invalid access policy: ${capability.id}`);
        }
      }
    }
    if (
      module.id !== builtin.id &&
      (module.surfaces?.length || module.tools?.length) &&
      typeof module.stage !== "function"
    )
      throw new Error(`Provider ${module.id} must supply a stage adapter`);
    for (const notification of module.notifications ?? []) {
      providerIdSchema.parse(notification.id);
      if (
        ["commit", "pr", "discord"].includes(notification.id) ||
        this.notifications.has(notification.id) ||
        notifications.has(notification.id)
      )
        throw new Error(`Duplicate or reserved notification provider: ${notification.id}`);
      if (typeof notification.deliver !== "function")
        throw new Error(`Missing notification adapter: ${notification.id}`);
      notifications.add(notification.id);
    }
    this.modules.set(module.id, module);
    for (const [kind, capabilities] of entries)
      for (const capability of capabilities)
        this.capabilities[kind].set(capability.id, { module, capability });
    for (const command of commands) this.commands.add(command);
    for (const notification of module.notifications ?? [])
      this.notifications.set(notification.id, notification);
    return this;
  }

  resolve(
    kind: ProviderReference["kind"],
    id: string,
    target?: string,
    placement?: ProviderPlacement
  ): ProviderReference {
    const entry = this.capabilities[kind].get(id);
    if (!entry) throw new Error(`unknown ${kind} ${id}`);
    const { module, capability } = entry;
    if (target && capability.targets?.length && !capability.targets.includes(target))
      throw new Error(`${kind} ${id} is unavailable on target ${target}`);
    if (
      (placement === "e2b" && module.id !== builtin.id) ||
      (placement && "placements" in capability && !capability.placements.includes(placement))
    )
      throw new Error(
        `Unsupported ${placement === "local-host" ? "local" : placement} ${kind === "surface" ? "view surface" : kind}: ${id}`
      );
    return { kind, id, provider: module.id, version: module.version };
  }

  module(reference: ProviderReference): ProviderModule<Stage> {
    const entry = this.capabilities[reference.kind].get(reference.id);
    if (
      !entry ||
      entry.module.id !== reference.provider ||
      entry.module.version !== reference.version
    )
      throw new Error(
        `Missing compatible provider ${reference.provider}@${reference.version} for ${reference.kind} ${reference.id}`
      );
    return entry.module;
  }

  commandsFor(kind: "tool" | "surface", id: string): readonly string[] {
    const capability = this.capabilities[kind].get(id)?.capability;
    return capability && "commands" in capability ? (capability.commands ?? []) : [];
  }

  accessPolicy(reference: ProviderReference): AccessPolicy {
    const module = this.module(reference);
    return module.accessPolicies!.find((policy) => policy.id === reference.id)!;
  }

  notification(id: string): NotificationProvider {
    const provider = this.notifications.get(id);
    if (!provider) throw new Error(`Unknown notification provider: ${id}`);
    return provider;
  }
}
