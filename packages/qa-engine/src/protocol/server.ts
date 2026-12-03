import { z } from "zod";
import { runContextSchema } from "./run-context";
import { projectIdSchema, executionSnapshotSchema } from "../execution-snapshot";
import { runEventSchema } from "./events";
import { verdictSchema, runUsageSchema, batchUsageSchema } from "./common";

export const serverIdSchema = projectIdSchema;
const text = z
  .string()
  .max(1024)
  .refine((s) => !s.includes("\0"));
export const submitBatchSchema = z.strictObject({
  flows: z.array(serverIdSchema).min(1).max(100),
  runContext: runContextSchema.optional(),
  target: serverIdSchema,
  runtime: z.enum(["claude-code", "pi"]).default("claude-code"),
  modelAccess: z.enum(["personal", "team"]).default("personal"),
  commit: z
    .string()
    .regex(/^[a-f0-9]{40,64}$/)
    .optional(),
  retries: z.union([z.literal(0), z.literal(1)]).default(1),
});
export type SubmitBatch = z.infer<typeof submitBatchSchema>;
export const batchDtoSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: serverIdSchema,
  id: serverIdSchema,
  trigger: z.enum(["developer", "pr-label", "schedule"]),
  createdAt: z.string().datetime(),
  request: submitBatchSchema,
  usage: batchUsageSchema.optional(),
});
export type BatchDto = z.infer<typeof batchDtoSchema>;
export const runDtoSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: serverIdSchema,
  id: serverIdSchema,
  flow: text,
  startedAt: z.number().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
  result: z
    .strictObject({
      verdict: verdictSchema,
      finishedAt: z.number().nonnegative(),
      usage: runUsageSchema.optional(),
      costStatus: z.enum(["recorded", "unavailable"]).optional(),
      errorReason: z.literal("budget").optional(),
    })
    .nullable(),
});
export type RunDto = z.infer<typeof runDtoSchema>;
export const eventsPageSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: serverIdSchema,
  runId: serverIdSchema,
  events: z.array(runEventSchema),
  next: z.number().int().nonnegative(),
});
export const credentialConnectSchema = z
  .strictObject({
    runtime: z.enum(["claude-code", "pi"]),
    kind: z.enum(["claude", "anthropic-key", "openai-key"]),
    token: z
      .string()
      .min(32)
      .max(65536)
      .regex(/^[!-~]+$/),
    expiresAt: z
      .number()
      .int()
      .positive()
      .max(8_640_000_000_000_000)
      .nullable()
      .refine((value) => value === null || value > Date.now()),
  })
  .refine((v) => (v.runtime === "claude-code" ? v.kind === "claude" : v.kind !== "claude"))
  .refine((v) =>
    ({
      claude: /^sk-ant-oat01-[A-Za-z0-9_-]+$/,
      "anthropic-key": /^sk-ant-api03-[A-Za-z0-9_-]+$/,
      "openai-key": /^sk-(?!ant-)[A-Za-z0-9_-]+$/,
    })[v.kind].test(v.token)
  );
export const credentialDtoSchema = z.strictObject({
  id: z.enum(["claude-code", "pi"]),
  expiresAt: z.number().nullable(),
  state: z.enum(["connected", "expired"]),
});
export type CredentialDto = z.infer<typeof credentialDtoSchema>;
export const leaseDtoSchema = z.strictObject({
  id: serverIdSchema,
  runId: serverIdSchema,
  state: z.enum(["active", "quarantined", "released"]),
  expiresAt: z.string().datetime(),
});
export type LeaseDto = z.infer<typeof leaseDtoSchema>;
export const batchesPageSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: serverIdSchema,
  batches: z.array(batchDtoSchema),
});
export const credentialsPageSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: serverIdSchema,
  credentials: z.array(credentialDtoSchema),
});
export const leasesPageSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: serverIdSchema,
  leases: z.array(leaseDtoSchema),
});
export type EventsPage = z.infer<typeof eventsPageSchema>;
export type BatchesPage = z.infer<typeof batchesPageSchema>;
export type CredentialsPage = z.infer<typeof credentialsPageSchema>;
export type LeasesPage = z.infer<typeof leasesPageSchema>;
const origin = z.url().refine((s) => {
  const u = new URL(s);
  return ["http:", "https:"].includes(u.protocol) && u.origin === s;
});
export const publicationKinds = ["catalog", "configuration", "diagnostics"] as const;
export type PublicationKind = (typeof publicationKinds)[number];
export const catalogDataSchema = z.strictObject({
  flows: z
    .array(
      z.strictObject({
        id: serverIdSchema,
        name: text,
        tags: z.array(serverIdSchema).max(100),
        revision: z.string().regex(/^[a-f0-9]{64}$/),
        prod: z.enum(["never", "safe"]),
      })
    )
    .max(10000),
});
export const configurationDataSchema = z.strictObject({
  targets: z
    .array(
      z.strictObject({
        name: serverIdSchema,
        origin,
        allow: z.array(text).max(100),
        prodSafeOnly: z.boolean(),
      })
    )
    .max(100),
  timeZone: text,
});
export const diagnosticsDataSchema = z.strictObject({
  target: serverIdSchema,
  checks: z
    .array(
      z.strictObject({
        id: z.enum([
          "runtime",
          "login",
          "browser",
          "accounts",
          "target",
          "database",
          "access",
          "gmail",
          "telegram",
          "models",
          "locking",
        ]),
        status: z.enum(["passed", "failed", "not_checked"]),
      })
    )
    .max(20),
});
const publicationBase = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: serverIdSchema,
  source: z.enum(["worker", "cli"]),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  capturedAt: z.string().datetime(),
});
export const publicationSchemas = {
  catalog: publicationBase.extend({ data: catalogDataSchema }),
  configuration: publicationBase.extend({ data: configurationDataSchema }),
  diagnostics: publicationBase.extend({ data: diagnosticsDataSchema }),
};
export type Publication = z.infer<(typeof publicationSchemas)[PublicationKind]>;
export type PublishedRead = { schemaVersion: 1; projectId: string } & (
  | { state: "recorded"; publication: Publication }
  | { state: "not-recorded" | "unknown" }
);
export type SnapshotRead = { schemaVersion: 1; projectId: string; runId: string } & (
  | { state: "recorded"; snapshot: z.infer<typeof executionSnapshotSchema> }
  | { state: "not-recorded" | "unknown" }
);
export const artifactPathSchema = z
  .string()
  .max(512)
  .regex(/^[a-zA-Z0-9_./-]+$/)
  .refine(
    (p) =>
      !p.startsWith("/") && p.split("/").every((part) => !!part && part !== "." && part !== "..")
  );
