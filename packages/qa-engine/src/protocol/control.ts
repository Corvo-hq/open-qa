import {
  browserCloseReasonSchema,
  browserIsolationSchema,
  observedWebDeviceSchema,
  visualInputSchema,
  webDeviceSchema,
  webPopupSchema,
} from "./web";
import { captureEvidenceRequestSchema, captureEvidenceResponseSchema } from "./evidence";
import { z } from "zod";
import {
  dimensionsSchema,
  expectResultSchema,
  conditionSchema,
  idSchema,
  jsonObjectSchema,
  millisecondsSchema,
  sequenceSchema,
  toolResultSchema,
} from "./common";
import { replayRequestSchema, replayResponseSchema } from "./cached-replay";
import { runEventSchema } from "./events";

const text = z.string().max(16000);
export const renderedContentSchema = z.discriminatedUnion("template", [
  z.strictObject({
    template: z.literal("chat"),
    title: text,
    messages: z
      .array(
        z.strictObject({
          id: idSchema.max(128),
          author: text,
          time: text,
          content: text,
          embeds: z
            .array(
              z.strictObject({
                title: text.optional(),
                description: text.optional(),
                fields: z
                  .array(z.strictObject({ name: text, value: text }))
                  .max(25)
                  .optional(),
                footer: text.optional(),
              })
            )
            .max(10)
            .optional(),
          buttons: z
            .array(
              z.strictObject({
                label: text,
                url: z
                  .url()
                  .refine((value) => {
                    const url = new URL(value);
                    return (
                      ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
                    );
                  })
                  .optional(),
              })
            )
            .max(25)
            .optional(),
        })
      )
      .max(200),
  }),
  z.strictObject({
    template: z.literal("telegram"),
    title: text,
    messages: z
      .array(
        z.strictObject({
          id: idSchema.max(128),
          author: text,
          time: text,
          html: z.string().max(64000),
          buttons: z
            .array(z.strictObject({ label: text }))
            .max(25)
            .optional(),
        })
      )
      .max(200),
  }),
  z.strictObject({
    template: z.literal("email"),
    from: text,
    subject: text,
    html: z.string().max(256000),
  }),
]);
export type RenderedContent = z.infer<typeof renderedContentSchema>;
export const renderViewRequestSchema = z.strictObject({
  view: idSchema,
  content: renderedContentSchema,
});
export const renderViewResponseSchema = z.strictObject({
  view: idSchema,
  rendered: z.literal(true),
});
export type RenderViewRequest = z.infer<typeof renderViewRequestSchema>;
export type RenderViewResponse = z.infer<typeof renderViewResponseSchema>;

const pageViewRequestSchema = z.strictObject({
  actor: idSchema,
  view: idSchema,
  type: z.literal("page"),
  url: z.url(),
  isolation: browserIsolationSchema.optional(),
  storageState: jsonObjectSchema.optional(),
  device: webDeviceSchema.optional(),
  popup: webPopupSchema.optional(),
  viewport: dimensionsSchema.optional(),
});
export const openViewRequestSchema = z.discriminatedUnion("type", [
  pageViewRequestSchema,
  z.strictObject({
    actor: idSchema,
    view: idSchema,
    type: z.literal("provider"),
    surface: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    url: z.url(),
  }),
  z.strictObject({
    actor: idSchema,
    view: idSchema,
    type: z.literal("rendered"),
    isolation: browserIsolationSchema.optional(),
    template: z.enum(["chat", "email", "telegram"]),
    email: z.strictObject({ address: z.email() }).optional(),
    telegram: z
      .strictObject({
        token: z.string().min(6).max(4096),
        chatId: z.union([z.number().int(), z.string().min(1).max(128)]),
      })
      .optional(),
    source: z
      .strictObject({ surface: z.literal("discord"), channel: z.string().regex(/^\d{1,20}$/) })
      .optional(),
    viewport: dimensionsSchema.optional(),
  }),
]);
export const openViewResponseSchema = z.strictObject({
  actor: idSchema,
  view: idSchema,
  type: z.enum(["page", "rendered"]),
  url: z.url(),
  viewport: dimensionsSchema.optional(),
  browser: z.string().max(200).optional(),
  device: z.string().max(200).optional(),
  isolation: browserIsolationSchema.optional(),
  browserSettings: observedWebDeviceSchema.optional(),
});
export const setStepRequestSchema = z.strictObject({
  recordPlaywright: z.boolean().optional(),
  actor: idSchema,
  step: idSchema.optional(),
  barrier: idSchema.optional(),
  level: z.enum(["semantic", "pixel", "hybrid"]),
});
export const setStepResponseSchema = setStepRequestSchema;
export type SetStepRequest = z.infer<typeof setStepRequestSchema>;
export type SetStepResponse = z.infer<typeof setStepResponseSchema>;

export const closeViewRequestSchema = z.strictObject({ view: idSchema });
export const closeViewResponseSchema = z.strictObject({
  view: idSchema,
  closed: z.literal(true),
  reason: browserCloseReasonSchema.optional(),
});
export const expectRequestSchema = z.strictObject({
  actor: idSchema,
  view: idSchema.optional(),
  step: idSchema.optional(),
  condition: conditionSchema,
  visual: visualInputSchema.optional(),
});
// The stage can return its safe condition so reconstructed events match its redacted echo.
export const expectResponseSchema = expectResultSchema.extend({
  condition: conditionSchema.optional(),
});
export const recordStartRequestSchema = z.strictObject({
  views: z.union([z.literal("all"), z.array(idSchema).min(1)]),
});
export const recordStopRequestSchema = recordStartRequestSchema;
export const recordingResponseSchema = z.strictObject({
  format: z.literal("rrweb"),
  recordings: z.array(z.strictObject({ view: idSchema, index: idSchema })),
});
export const recordStartResponseSchema = recordingResponseSchema;
export const recordStopResponseSchema = recordingResponseSchema;
export const artifactSchema = z.strictObject({
  path: idSchema,
  contentType: idSchema,
  bytes: z.number().int().nonnegative(),
});
export const flushArtifactsRequestSchema = z.strictObject({
  destination: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("directory"), path: idSchema }),
    z.strictObject({
      type: z.literal("signed-urls"),
      urls: z.record(idSchema, z.url()),
      snapshot: idSchema.optional(),
    }),
  ]),
});
export const flushArtifactsResponseSchema = z.strictObject({
  artifacts: z.array(artifactSchema),
  snapshot: idSchema.optional(),
});
export const healthRequestSchema = z.strictObject({});
export const healthResponseSchema = z.strictObject({
  status: z.enum(["starting", "ready", "stopping"]),
  t: millisecondsSchema,
});
export const eventsRequestSchema = z.strictObject({ afterSeq: sequenceSchema.default(0) });
export const eventsResponseSchema = z.array(runEventSchema);

export const executeToolsRequestSchema = z.strictObject({
  calls: z
    .array(z.strictObject({ actor: idSchema, tool: idSchema.max(128), args: jsonObjectSchema }))
    .min(1)
    .max(32),
});
export const executeToolsResponseSchema = z.strictObject({ results: z.array(toolResultSchema) });
export type ExecuteToolsRequest = z.infer<typeof executeToolsRequestSchema>;
export type ExecuteToolsResponse = z.infer<typeof executeToolsResponseSchema>;

export const fireRequestSchema = z.strictObject({
  barrier: idSchema,
  actors: z
    .array(idSchema)
    .min(1)
    .max(100)
    .refine((actors) => new Set(actors).size === actors.length, "Duplicate actors"),
});
export const fireResponseSchema = z.strictObject({
  barrier: idSchema,
  actions: z.array(
    z.strictObject({
      actor: idSchema,
      step: idSchema,
      tool: idSchema,
      startedAt: millisecondsSchema.optional(),
      ok: z.boolean(),
    })
  ),
  maxSkewMs: millisecondsSchema,
});
export type FireRequest = z.infer<typeof fireRequestSchema>;
export type FireResponse = z.infer<typeof fireResponseSchema>;

export const controlSchemas = {
  captureEvidence: {
    request: captureEvidenceRequestSchema,
    response: captureEvidenceResponseSchema,
  },
  replay: { request: replayRequestSchema, response: replayResponseSchema },
  addRedactions: {
    request: z.strictObject({ values: z.array(z.string().min(1).max(65536)).max(10000) }),
    response: z.strictObject({ ok: z.literal(true) }),
  },
  executeTools: { request: executeToolsRequestSchema, response: executeToolsResponseSchema },
  fire: { request: fireRequestSchema, response: fireResponseSchema },
  setStep: { request: setStepRequestSchema, response: setStepResponseSchema },
  openView: { request: openViewRequestSchema, response: openViewResponseSchema },
  renderView: { request: renderViewRequestSchema, response: renderViewResponseSchema },
  closeView: { request: closeViewRequestSchema, response: closeViewResponseSchema },
  expect: { request: expectRequestSchema, response: expectResponseSchema },
  recordStart: { request: recordStartRequestSchema, response: recordStartResponseSchema },
  recordStop: { request: recordStopRequestSchema, response: recordStopResponseSchema },
  flushArtifacts: { request: flushArtifactsRequestSchema, response: flushArtifactsResponseSchema },
  health: { request: healthRequestSchema, response: healthResponseSchema },
  events: { request: eventsRequestSchema, response: eventsResponseSchema },
} as const;

export type OpenViewRequest = z.infer<typeof openViewRequestSchema>;
export type OpenViewResponse = z.infer<typeof openViewResponseSchema>;
export type CloseViewRequest = z.infer<typeof closeViewRequestSchema>;
export type CloseViewResponse = z.infer<typeof closeViewResponseSchema>;
export type ExpectRequest = z.infer<typeof expectRequestSchema>;
export type ExpectResponse = z.infer<typeof expectResponseSchema>;
export type RecordStartRequest = z.infer<typeof recordStartRequestSchema>;
export type RecordStartResponse = z.infer<typeof recordStartResponseSchema>;
export type RecordStopRequest = z.infer<typeof recordStopRequestSchema>;
export type RecordStopResponse = z.infer<typeof recordStopResponseSchema>;
export type Artifact = z.infer<typeof artifactSchema>;
export type FlushArtifactsRequest = z.infer<typeof flushArtifactsRequestSchema>;
export type FlushArtifactsResponse = z.infer<typeof flushArtifactsResponseSchema>;
export type HealthRequest = z.infer<typeof healthRequestSchema>;
export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type EventsRequest = z.infer<typeof eventsRequestSchema>;
export type EventsResponse = z.infer<typeof eventsResponseSchema>;
