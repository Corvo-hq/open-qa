import { z } from "zod";
const configSchema = z.object({
  projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  instanceId: z.string().regex(/^[a-f0-9]{32}$/),
  key: z.string().regex(/^[a-f0-9]{64}$/),
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
  consumed: z.boolean(),
  controlSocket: z.string().optional(),
  qaRoot: z.string(),
  port: z.number().int().min(1).max(65535),
  protocol: z.literal(1),
  fingerprint: z.string(),
  readyToken: z.string(),
  lockRoot: z.string().optional(),
});
let cached: z.infer<typeof configSchema> | undefined;
export function localConfig() {
  cached ??= configSchema.parse(JSON.parse(process.env.QA_STUDIO_SESSION ?? "null"));
  return cached;
}
