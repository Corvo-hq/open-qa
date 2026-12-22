import { createHash } from "node:crypto";
import { z } from "zod";
import { conditionSchema, type RunEvent } from "./protocol";
import { SecretRedactor } from "./secret-redactor";
import {
  webToolNames,
  screenToolNames,
  telegramToolNames,
  discordToolNames,
  emailToolNames,
} from "./protocol/tools";

export const replayCacheKeySchema = z.strictObject({
  flowKey: z.string().min(1),
  stepHash: z.string().regex(/^[a-f0-9]{64}$/),
  targetOriginHash: z.string().regex(/^[a-f0-9]{64}$/),
  actor: z.string().min(1),
  persona: z.string().optional(),
});
export type ReplayCacheKey = z.infer<typeof replayCacheKeySchema>;
export { replayCommandSchema, type ReplayCommand } from "./protocol/cached-replay";
import {
  replayCommandSchema,
  replaySecretsAllowed,
  type ReplayCommand,
} from "./protocol/cached-replay";
export const replayCacheDraftSchema = z.strictObject({
  schemaVersion: z.literal(1),
  key: replayCacheKeySchema,
  runId: z.string().min(1),
  step: z.string().min(1),
  createdAt: z.number().finite().nonnegative(),
  commands: z.array(replayCommandSchema),
  postconditions: z.array(conditionSchema).min(1),
  healing: z
    .strictObject({ sourceVersion: z.number().int().positive(), mode: z.enum(["auto", "review"]) })
    .optional(),
  approval: z.enum(["pending", "approved", "rejected"]).optional(),
  healedBy: z.string().min(1).optional(),
  approvedBy: z.string().min(1).optional(),
  approvedAt: z.number().finite().nonnegative().optional(),
  rejectedBy: z.string().min(1).optional(),
  rejectedAt: z.number().finite().nonnegative().optional(),
});
export const replayCacheEntrySchema = replayCacheDraftSchema.extend({
  version: z.number().int().positive(),
});
export type ReplayCacheDraft = z.infer<typeof replayCacheDraftSchema>;
export type ReplayCacheEntry = z.infer<typeof replayCacheEntrySchema>;
export interface ReplayCache {
  append(entry: ReplayCacheDraft): Promise<ReplayCacheEntry>;
  latest(key: ReplayCacheKey): Promise<ReplayCacheEntry | undefined>;
  history(key: ReplayCacheKey): Promise<ReplayCacheEntry[]>;
  pending?(key?: ReplayCacheKey): Promise<ReplayCacheEntry[]>;
  approve?(id: string, review?: CacheReview): Promise<ReplayCacheEntry>;
  reject?(id: string, rejectedBy?: string): Promise<ReplayCacheEntry>;
}
export interface CacheReview {
  approvedBy: string;
  requireIndependentReview?: boolean;
}
export function approveReplayCache(
  entry: ReplayCacheEntry,
  redactor: SecretRedactor,
  review: CacheReview = { approvedBy: "local" }
): ReplayCacheEntry {
  if (entry.approval !== "pending") throw new Error("Cache version is not pending");
  if (cacheContainsPrivateData(entry, redactor)) throw new Error("Cache contains private data");
  if (
    review.requireIndependentReview &&
    (!entry.healedBy || entry.healedBy === "local" || entry.healedBy === review.approvedBy)
  )
    throw new Error("Cache requires an independent reviewer and a known heal principal");
  return replayCacheEntrySchema.parse({
    ...entry,
    approval: "approved",
    approvedBy: review.approvedBy,
    approvedAt: Date.now(),
  });
}
export function rejectReplayCache(entry: ReplayCacheEntry, rejectedBy = "local"): ReplayCacheEntry {
  if (entry.approval !== "pending") throw new Error("Cache version is not pending");
  return replayCacheEntrySchema.parse({
    ...entry,
    approval: "rejected",
    rejectedBy,
    rejectedAt: Date.now(),
  });
}
// Compare action intent, not the screenshot path or coordinates captured on this run.
function commandIdentity(command: ReplayCommand, includeArgs = true): string {
  const target = command.target;
  const identity =
    target?.layer === "semantic" && ((target.role && target.name) || target.label)
      ? { layer: target.layer, role: target.role, name: target.name, label: target.label }
      : target?.layer === "pixel"
        ? {
            ...target,
            crop: undefined,
            cropMasked: undefined,
            end: target.end && { ...target.end, crop: undefined, cropMasked: undefined },
          }
        : target && { ...target, crop: undefined, cropMasked: undefined };
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([, item]) => item !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => [key, canonical(item)])
          )
        : value;
  return JSON.stringify(
    canonical({
      tool: command.tool,
      args: includeArgs ? command.args : { view: command.args.view },
      arm: command.arm,
      target: identity,
    })
  );
}
export function composeHealedCommands(
  prefix: ReplayCommand[],
  actions: ReplayCommand[]
): { commands: ReplayCommand[]; overlap: boolean } {
  const completed = prefix.map((command) => commandIdentity(command));
  const incoming = actions.map((command) => commandIdentity(command));
  const destinations = new Set(prefix.map((command) => commandIdentity(command, false)));
  const overlap = actions.some((command) => destinations.has(commandIdentity(command, false)));
  // An agent may restart at any already completed command. Remove only a matching
  // leading contiguous run; repeated actions later in its repair still require review.
  let repeated = 0;
  for (let start = 0; start < completed.length; start++) {
    let count = 0;
    while (
      start + count < completed.length &&
      count < incoming.length &&
      completed[start + count] === incoming[count]
    )
      count++;
    repeated = Math.max(repeated, count);
  }
  return { commands: [...prefix, ...actions.slice(repeated)], overlap };
}
export function replayCacheKey(key: ReplayCacheKey): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        key.flowKey,
        key.stepHash,
        key.actor,
        key.persona ?? null,
        key.targetOriginHash,
      ])
    )
    .digest("hex");
}
// Keep credentials, query parameters and paths out of the environment identity.
export function replayTargetOriginHash(url: string): string {
  return createHash("sha256").update(new URL(url).origin).digest("hex");
}
const observations = new Set([
  "view_list",
  "view_snapshot",
  "view_screenshot",
  "view_text",
  "telegram_read",
  "discord_read",
  "email_read",
  "step_done",
  "step_blocked",
  "vars_get",
]);
const supported = new Set<string>([
  ...webToolNames,
  ...screenToolNames,
  ...telegramToolNames,
  ...discordToolNames,
  ...emailToolNames,
]);
const needsTarget = new Set(["web_click", "web_fill", "web_press", "web_select"]);
export function cacheContainsPrivateData(value: unknown, redactor: SecretRedactor): boolean {
  if (typeof value === "string")
    return redactor.contains(value) || /\[redacted\]|\*\*\*/.test(value);
  if (Array.isArray(value)) return value.some((item) => cacheContainsPrivateData(item, redactor));
  if (value && typeof value === "object")
    return Object.entries(value).some(
      ([key, item]) =>
        cacheContainsPrivateData(key, redactor) || cacheContainsPrivateData(item, redactor)
    );
  return false;
}

export function normalizeActions(
  events: readonly RunEvent[],
  redactor: SecretRedactor
): ReplayCommand[] | undefined {
  const commands: ReplayCommand[] = [];
  const actions = events.filter(
    (event): event is Extract<RunEvent, { kind: "action" }> =>
      event.kind === "action" && event.by === "agent" && !observations.has(event.tool)
  );
  for (const [i, event] of actions.entries()) {
    // A failed tool may already have changed the page; only a later successful retry makes it reusable.
    if (!event.ok) {
      const retry = actions[i + 1];
      if (
        !retry ||
        retry.actor !== event.actor ||
        retry.tool !== event.tool ||
        JSON.stringify(retry.args) !== JSON.stringify(event.args)
      )
        return undefined;
      continue;
    }
    const armed = event.tool === "arm";
    const tool = armed ? String(event.args.tool) : event.tool;
    const sourceArgs = armed ? (event.args.args as typeof event.args) : event.args;
    if (!supported.has(tool) || !sourceArgs || typeof sourceArgs !== "object") return undefined;
    const { ref, targetRef, ...args } = sourceArgs;
    if (targetRef !== undefined || Object.keys(args).some((key) => /selector|xpath|css/i.test(key)))
      return undefined;
    let target = event.target;
    if (target?.layer === "semantic") {
      const { ref: _ref, ...semantic } = target;
      target = semantic;
      if (!(target.role && target.name) && !target.label && !target.point) return undefined;
    }
    if ((needsTarget.has(tool) || ref !== undefined) && !target) return undefined;
    const parsed = replayCommandSchema.safeParse({
      tool,
      args,
      ...(armed && { arm: true }),
      ...(target && { target }),
    });
    if (
      !parsed.success ||
      !replaySecretsAllowed(parsed.data) ||
      cacheContainsPrivateData(parsed.data, redactor)
    )
      return undefined;
    commands.push(parsed.data);
  }
  return commands;
}

export function replayCacheId(entry: ReplayCacheEntry): string {
  return `${replayCacheKey(entry.key)}:${entry.version}`;
}
export function parseReplayCacheId(id: string): { digest: string; version: number } {
  const match = /^([a-f0-9]{64}):([1-9][0-9]*)$/.exec(id);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error("Invalid cache ID");
  return { digest: match[1], version: Number(match[2]) };
}
