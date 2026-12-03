import { gmailCredentialsSchema } from "./vendor/gmail";
import { readFile } from "node:fs/promises";
import { providerReferenceSchema } from "@corvo/qa-engine";
import { z } from "zod";
import { idSchema, systemConfigSchema } from "@corvo/qa-engine/protocol";
import { pageConfigSchema } from "./page-policy";

const tokenSchema = z.string().min(32, "Tokens must be at least 32 characters");

export const stageConfigSchema = z
  .strictObject({
    providers: z.array(providerReferenceSchema).optional(),
    host: z.string().min(1).default("127.0.0.1"),
    port: z.number().int().min(0).max(65535),
    // Working directory: events.ndjson and later the run's artifacts.
    dir: z.string().min(1),
    headed: z.boolean().optional(),
    page: pageConfigSchema.optional(),
    email: gmailCredentialsSchema.optional(),
    discord: z.strictObject({ botToken: z.string().min(3).max(4096) }).optional(),
    systems: systemConfigSchema.optional(),
    redactions: z.array(z.string().min(1).max(65536)).max(10000).optional(),
    conductorToken: tokenSchema,
    watchToken: tokenSchema.optional(),
    actorTokens: z
      .record(idSchema, tokenSchema)
      .refine((tokens) => Object.keys(tokens).length > 0, "At least one actor token is required"),
  })
  .refine((config) => !config.email || !!config.page, "Email requires page configuration")
  .refine((config) => !config.discord || !!config.page, {
    message: "Discord requires page configuration",
  })
  .refine(
    (config) => !config.page || !config.systems || config.page.target === config.systems.target,
    "System and page targets must agree"
  )
  .refine(
    (config) => {
      const tokens = [
        config.conductorToken,
        ...(config.watchToken ? [config.watchToken] : []),
        ...Object.values(config.actorTokens),
      ];
      return new Set(tokens).size === tokens.length;
    },
    { message: "Every token must be unique", path: ["actorTokens"] }
  );
export type StageConfig = z.infer<typeof stageConfigSchema>;
export type StageConfigInput = z.input<typeof stageConfigSchema>;

export async function loadStageConfig(path: string): Promise<StageConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(`Cannot read stage config ${path}: ${(err as Error).message}`, { cause: err });
  }
  const parsed = stageConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid stage config ${path}:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export function loadStageEnvironment(
  env: Record<string, string | undefined> = process.env
): StageConfig {
  const raw = env.QA_STAGE_CONFIG;
  // Consume credentials before a browser or any other subprocess can inherit them.
  delete env.QA_STAGE_CONFIG;
  try {
    return stageConfigSchema.parse(JSON.parse(raw ?? ""));
  } catch {
    throw new Error("Invalid QA_STAGE_CONFIG");
  }
}
