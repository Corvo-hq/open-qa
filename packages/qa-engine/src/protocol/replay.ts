import { z } from "zod";
import { browserIsolationSchema, observedWebDeviceSchema } from "./web";
import { idSchema, jsonObjectSchema, millisecondsSchema } from "./common";

export const rrwebEventSchema = jsonObjectSchema.and(
  z.object({
    type: z.number().int().nonnegative(),
    timestamp: millisecondsSchema,
    data: z.json(),
  })
);
// t is stage receipt time; the browser timestamp stays inside event unchanged.
export const replayEventSchema = z.strictObject({
  seq: z.number().int().positive(),
  t: millisecondsSchema,
  view: idSchema,
  event: rrwebEventSchema,
});
export type RrwebEvent = z.infer<typeof rrwebEventSchema>;
export type ReplayEvent = z.infer<typeof replayEventSchema>;

const rangeSchema = z.strictObject({ first: millisecondsSchema, last: millisecondsSchema });
const pointerSchema = z.strictObject({ block: idSchema, seq: z.number().int().positive() });
export const replayCheckpointSchema = z.strictObject({
  meta: pointerSchema,
  snapshot: pointerSchema,
});
export const replayIndexSchema = z.strictObject({
  schemaVersion: z.literal(1),
  view: idSchema,
  calibrations: z.array(
    z.strictObject({
      document: idSchema,
      seq: z.number().int().positive(),
      browserTime: millisecondsSchema,
      t: millisecondsSchema,
    })
  ),
  checkpoints: z.array(replayCheckpointSchema),
  blocks: z.array(
    z.strictObject({
      path: idSchema,
      seq: rangeSchema,
      timestamp: rangeSchema,
      t: rangeSchema,
      bytes: z.number().int().nonnegative(),
      rawBytes: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      checkpoint: replayCheckpointSchema.nullable(),
    })
  ),
});
export type ReplayIndex = z.infer<typeof replayIndexSchema>;
export type ReplayCheckpoint = z.infer<typeof replayCheckpointSchema>;

export const replayAssetsSchema = z.record(
  idSchema,
  z.strictObject({
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    mime: idSchema,
    bytes: z.number().int().nonnegative(),
  })
);
export type ReplayAssets = z.infer<typeof replayAssetsSchema>;
const replayManifestV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  format: z.literal("rrweb"),
  recorder: z.strictObject({ name: z.literal("@rrweb/record"), version: idSchema }),
  player: z.strictObject({ name: z.literal("@rrweb/replay"), version: idSchema }),
  assets: idSchema,
  views: z.array(
    z.strictObject({
      view: idSchema,
      index: idSchema,
      browser: idSchema,
      viewport: z.strictObject({ width: z.number().positive(), height: z.number().positive() }),
      segments: z.array(
        z.strictObject({
          document: idSchema,
          firstSeq: z.number().int().positive(),
          lastSeq: z.number().int().nonnegative(),
          missing: z.array(
            z.enum([
              "canvas",
              "cross-origin-iframe",
              "page-crash",
              "unflushed-tail",
              "resource-limit",
              "recording-failed",
            ])
          ),
        })
      ),
    })
  ),
  warnings: z.array(z.string()),
});
const replayManifestV2Schema = replayManifestV1Schema.extend({
  schemaVersion: z.literal(2),
  views: z.array(
    replayManifestV1Schema.shape.views.element.extend({
      isolation: browserIsolationSchema.optional(),
      browserSettings: observedWebDeviceSchema.optional(),
      segments: z.array(
        replayManifestV1Schema.shape.views.element.shape.segments.element.extend({
          isolation: browserIsolationSchema.optional(),
        })
      ),
    })
  ),
});
export const replayManifestSchema = z.discriminatedUnion("schemaVersion", [
  replayManifestV1Schema,
  replayManifestV2Schema,
]);
export type ReplayManifest = z.infer<typeof replayManifestSchema>;
