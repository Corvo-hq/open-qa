import { z } from "zod";

// Match provider prefixes with a payload, opaque legacy keys, or long key material.
// Short hyphenated field names and bare format prefixes also appear in public metadata.
export const providerKeyPattern =
  /\bsk-(?:(?:ant-(?:api|oat)\d+-|proj-|svcacct-|admin-)[A-Za-z0-9_-]+|[A-Za-z0-9_-]{32,})/;

export const gatewayModelSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((id) => !providerKeyPattern.test(id), "Credentials are not model identifiers");

export const modelPresets = {
  anthropic: ["sonnet", "opus", "haiku"],
  openai: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.6-sol"],
} as const;
export type ModelProvider = keyof typeof modelPresets;
export const modelIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/, "Expected a model identifier")
  .refine((id) => !/\bsk-/i.test(id), "Credentials are not model identifiers");
export const modelSettingsSchema = z.strictObject({
  provider: z.enum(["anthropic", "openai"]).optional(),
  auth: z.enum(["subscription", "api-key"]).optional(),
  model: modelIdSchema.optional(),
  keyEnv: z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]{0,127}$/, "Expected an environment variable name, never a key")
    .optional(),
});
export type ModelSettings = z.infer<typeof modelSettingsSchema>;
export function validateModel(
  provider: ModelProvider,
  model?: string,
  field = "modelSettings.model"
) {
  if (!model) return;
  if (!modelIdSchema.safeParse(model).success)
    throw new Error(`Invalid model identifier in ${field}`);
  const anthropic = /^(?:anthropic\/|claude(?:-|$)|sonnet$|opus$|haiku$)/i.test(model);
  const openai = /^(?:openai\/|gpt-|o[1-9](?:-|$)|chatgpt-|codex-|ft:gpt-)/i.test(model);
  if ((provider === "openai" && anthropic) || (provider === "anthropic" && openai))
    throw new Error(`${field} (${model}) does not belong to the ${provider} provider`);
}
