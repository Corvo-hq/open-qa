import { z } from "zod";
import { observedWebViewSchema, webDeviceSchema, type ObservedWebView } from "./protocol/web";
import { providerIdSchema, providerReferenceSchema } from "./providers";
import type { JsonObject } from "./protocol/common";

export const projectIdSchema = z
  .string()
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/,
    "projectId must be a persistent opaque identifier (letters, digits, underscores or hyphens)"
  );
export const timeZoneSchema = z.string().refine((value) => {
  try {
    if (/^[+-]/.test(value)) return false;
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, "timeZone must be an IANA time zone");
const revisionSchema = z.strictObject({
  source: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const capabilitiesSchema = z.strictObject({
  surfaces: z.array(z.enum(["web", "telegram", "discord"])),
  recording: z.array(z.literal("rrweb")),
  levels: z.array(z.enum(["semantic", "pixel", "hybrid"])),
});
const legacyObservationSchema = z.strictObject({
  runtime: z.enum(["claude-code", "codex", "scripted"]).nullable(),
  modelAccess: z.enum(["login", "env"]).nullable(),
  credentialSource: z.enum(["subscription-token", "local-login", "model-env"]).nullable(),
  placement: z.enum(["local-host", "e2b"]).nullable(),
  capabilities: capabilitiesSchema.nullable(),
});
// Strict allowlists are intentional: every field addition/removal requires a new
// schemaVersion so old readers classify it as unsupported rather than invalid v1.
const executionSnapshotV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  capturedAt: z.number().finite().nonnegative(),
  projectId: projectIdSchema,
  timeZone: z.strictObject({
    value: timeZoneSchema,
    source: z.enum(["config", "machine", "fallback"]),
  }),
  definitions: z.strictObject({
    flow: revisionSchema,
    suite: revisionSchema.nullable(),
    config: revisionSchema.nullable(),
  }),
  target: z.strictObject({
    name: z.string(),
    origin: z
      .url()
      .refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return ["http:", "https:"].includes(url.protocol) && value === url.origin;
      })
      .nullable(),
    allow: z.array(z.string()),
    access: z.enum(["cloudflare", "none"]),
    prodSafeOnly: z.boolean(),
  }),
  effective: z.strictObject({
    prod: z.enum(["never", "safe"]),
    tier: z.enum(["T1", "T2", "T3", "T4"]).nullable(),
    budget: z
      .strictObject({
        actions: z.number().positive().optional(),
        minutes: z.number().positive().optional(),
      })
      .nullable(),
    record: z.array(z.literal("rrweb")),
    retries: z.union([z.literal(0), z.literal(1)]),
    level: z.literal("pixel").nullable(),
    headed: z.boolean(),
  }),
  declared: z.strictObject({
    runtime: z.enum(["claude-code", "codex"]),
    modelAccess: z.literal("login"),
    placement: z.enum(["local-host", "e2b"]),
    capabilities: capabilitiesSchema,
  }),
  observed: legacyObservationSchema.extend({
    modelAccess: z.literal("login").nullable(),
    credentialSource: z.enum(["subscription-token", "local-login"]).nullable(),
  }),
  versions: z.strictObject({
    cli: z.string(),
    engine: z.string(),
    node: z.string(),
    commit: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .nullable(),
    dirty: z.boolean().nullable(),
  }),
  environment: z.strictObject({
    subscriptionToken: z.enum(["set", "missing", "unknown"]),
    cloudflareAccess: z.enum(["set", "missing", "unknown"]),
  }),
});
const executionSnapshotV2Schema = executionSnapshotV1Schema.extend({
  schemaVersion: z.literal(2),
  target: executionSnapshotV1Schema.shape.target.extend({
    revision: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .optional(),
  }),
});
const executionSnapshotV3Schema = executionSnapshotV2Schema.extend({
  schemaVersion: z.literal(3),
  declared: executionSnapshotV2Schema.shape.declared.extend({
    modelAccess: z.enum(["login", "env"]),
    agentAt: z.enum(["host", "stage"]),
  }),
  observed: legacyObservationSchema,
});
const executionSnapshotV4Schema = executionSnapshotV3Schema.extend({
  schemaVersion: z.literal(4),
  effective: executionSnapshotV3Schema.shape.effective.extend({
    budget: executionSnapshotV1Schema.shape.effective.shape.budget
      .unwrap()
      .extend({
        usd: z.number().positive().optional(),
        enforcement: z.enum(["reported", "hard"]).optional(),
      })
      .nullable(),
  }),
});
const executionSnapshotV5Schema = executionSnapshotV4Schema.extend({
  schemaVersion: z.literal(5),
  declared: executionSnapshotV4Schema.shape.declared.extend({
    heal: z.strictObject({
      runtime: z.enum(["claude-code", "codex", "pi"]),
      model: z.string().nullable(),
      modelAccess: z.enum(["login", "env"]),
    }),
  }),
});
const neutralCapabilitiesSchema = capabilitiesSchema.extend({
  surfaces: z.array(z.enum(["web", "telegram", "discord", "email", "testapp", "desktop"])),
});
const executionSnapshotV6Schema = executionSnapshotV5Schema.extend({
  schemaVersion: z.literal(6),
  declared: executionSnapshotV5Schema.shape.declared.extend({
    capabilities: neutralCapabilitiesSchema,
  }),
  observed: legacyObservationSchema.extend({ capabilities: neutralCapabilitiesSchema.nullable() }),
});
const providerCapabilitiesSchema = neutralCapabilitiesSchema.extend({
  surfaces: z.array(providerIdSchema),
  providers: z.array(providerReferenceSchema),
});
const executionSnapshotV7Schema = executionSnapshotV6Schema.extend({
  schemaVersion: z.literal(7),
  target: executionSnapshotV6Schema.shape.target.extend({ access: providerIdSchema }),
  declared: executionSnapshotV6Schema.shape.declared.extend({
    capabilities: providerCapabilitiesSchema,
  }),
  observed: legacyObservationSchema.extend({ capabilities: providerCapabilitiesSchema.nullable() }),
});
const executionSnapshotV8Schema = executionSnapshotV7Schema.extend({
  schemaVersion: z.literal(8),
  declared: executionSnapshotV7Schema.shape.declared.extend({
    runtime: z.enum(["claude-code", "codex", "pi"]),
    webDevices: z.record(z.string(), webDeviceSchema).optional(),
  }),
  observed: executionSnapshotV7Schema.shape.observed.extend({
    browserViews: z.array(observedWebViewSchema),
  }),
});
export const executionSnapshotSchema = z.discriminatedUnion("schemaVersion", [
  executionSnapshotV1Schema,
  executionSnapshotV2Schema,
  executionSnapshotV3Schema,
  executionSnapshotV4Schema,
  executionSnapshotV5Schema,
  executionSnapshotV6Schema,
  executionSnapshotV7Schema,
  executionSnapshotV8Schema,
]);
export type ExecutionSnapshot = z.infer<typeof executionSnapshotSchema>;
export const executionObservationSchema = legacyObservationSchema.extend({
  browserViews: z.array(observedWebViewSchema).optional(),
  capabilities: z
    .union([capabilitiesSchema, neutralCapabilitiesSchema, providerCapabilitiesSchema])
    .nullable(),
});
export type ExecutionObservation = z.infer<typeof executionObservationSchema>;
export type DefinitionRevision = z.infer<typeof revisionSchema>;

export function readExecutionSnapshot(input: unknown) {
  if (input === undefined) return { status: "not-recorded", label: "Not recorded" } as const;
  if (
    input &&
    typeof input === "object" &&
    "schemaVersion" in input &&
    typeof input.schemaVersion === "number" &&
    Number.isInteger(input.schemaVersion) &&
    input.schemaVersion !== 1 &&
    input.schemaVersion !== 2 &&
    input.schemaVersion !== 3 &&
    input.schemaVersion !== 4 &&
    input.schemaVersion !== 5 &&
    input.schemaVersion !== 6 &&
    input.schemaVersion !== 7 &&
    input.schemaVersion !== 8
  )
    return {
      status: "unsupported",
      schemaVersion: input.schemaVersion,
      label: "Unsupported snapshot version",
    } as const;
  const parsed = executionSnapshotSchema.safeParse(input);
  return parsed.success
    ? ({ status: "recorded", snapshot: parsed.data } as const)
    : ({ status: "invalid", label: "Invalid execution snapshot" } as const);
}

export function withExecutionObservation(
  metadata: JsonObject | undefined,
  observation: ExecutionObservation
): JsonObject {
  const snapshot = readExecutionSnapshot(metadata?.executionSnapshot);
  if (snapshot.status !== "recorded")
    throw new Error("Cannot record observations without a valid execution snapshot");
  const parsed = executionObservationSchema.safeParse(observation);
  if (!parsed.success) throw new Error("Invalid execution observation");
  const { browserViews, ...current } = parsed.data;
  const observed =
    snapshot.snapshot.schemaVersion === 8
      ? { ...current, browserViews: browserViews ?? snapshot.snapshot.observed.browserViews }
      : current;
  const updated = executionSnapshotSchema.parse({ ...snapshot.snapshot, observed });
  return { ...metadata, executionSnapshot: updated };
}

export function withExecutionBrowserViews(
  metadata: JsonObject | undefined,
  browserViews: readonly ObservedWebView[] | undefined
): JsonObject | undefined {
  if (!browserViews?.length) return metadata;
  const read = readExecutionSnapshot(metadata?.executionSnapshot);
  if (
    read.status !== "recorded" ||
    (read.snapshot.schemaVersion !== 7 && read.snapshot.schemaVersion !== 8)
  )
    return metadata;
  const snapshot = executionSnapshotV8Schema.parse({
    ...read.snapshot,
    schemaVersion: 8,
    observed: { ...read.snapshot.observed, browserViews },
  });
  return { ...metadata, executionSnapshot: snapshot };
}
