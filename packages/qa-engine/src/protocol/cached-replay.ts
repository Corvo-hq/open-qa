import { z } from "zod";
import {
  actionTargetSchema,
  conditionSchema,
  idSchema,
  jsonObjectSchema,
  secretReferencePattern,
} from "./common";
import {
  webToolNames,
  screenToolNames,
  telegramToolNames,
  discordToolNames,
  emailToolNames,
} from "./tools";
export const replayTargetSchema = z.discriminatedUnion("layer", [
  actionTargetSchema.options[0].omit({ ref: true }),
  actionTargetSchema.options[1],
]);
export const replayCommandSchema = z.strictObject({
  tool: z.enum([
    ...webToolNames,
    ...screenToolNames,
    ...telegramToolNames,
    ...discordToolNames,
    ...emailToolNames,
  ]),
  args: jsonObjectSchema,
  target: replayTargetSchema.optional(),
  arm: z.literal(true).optional(),
});

export type ReplayCommand = z.infer<typeof replayCommandSchema>;
export const replayRequestSchema = z.strictObject({
  actor: idSchema,
  step: idSchema,
  commands: z
    .array(
      replayCommandSchema.extend({
        cropImage: z.string().max(262144).optional(),
        endCropImage: z.string().max(262144).optional(),
      })
    )
    .max(256),
  postconditions: z.array(conditionSchema).min(1).max(100),
});
export const replayResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({
    ok: z.literal(false),
    completed: z.array(replayCommandSchema).optional(),
    retrySafe: z.boolean().optional(),
    commandIndex: z.number().int().nonnegative(),
    reason: z.string().min(1).max(2000),
  }),
]);
export type ReplayRequest = z.infer<typeof replayRequestSchema>;
export type ReplayResponse = z.infer<typeof replayResponseSchema>;

// Only data-entry fields may receive credentials. Never inject into identities,
// locators, URLs, keyboard shortcuts, object keys, metadata or expectations.
export const hasReplaySecretReference = (value: unknown): boolean =>
  typeof value === "string"
    ? /{{\s*secrets\b/i.test(value)
    : Array.isArray(value)
      ? value.some(hasReplaySecretReference)
      : value !== null && typeof value === "object"
        ? Object.entries(value).some(
            ([key, item]) => hasReplaySecretReference(key) || hasReplaySecretReference(item)
          )
        : false;

export function replaySecretsAllowed(command: ReplayCommand): boolean {
  const allowed: Record<string, string> = {
    web_fill: "value",
    screen_type: "text",
    telegram_send: "text",
  };
  const { args, ...metadata } = command;
  if (hasReplaySecretReference(metadata)) return false;
  return Object.entries(args).every(
    ([key, value]) =>
      !hasReplaySecretReference(key) &&
      (!hasReplaySecretReference(value) ||
        (key === allowed[command.tool] &&
          typeof value === "string" &&
          !hasReplaySecretReference(value.replace(secretReferencePattern, ""))))
  );
}
