import { z } from "zod";
import { idSchema } from "./common";
import { webToolNames } from "./tools";

const identifier = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const selector = z.string().trim().min(1).max(240);
const nonblank = z.string().trim().min(1).max(240);
const size = z.strictObject({
  width: z.number().int().min(1).max(2560),
  height: z.number().int().min(1).max(2560),
});
export const browserCloseReasonSchema = z.enum(["context_close_timeout", "browser_disconnected"]);
export const browserIsolationSchema = z.enum(["context", "process"]);
const browser = z.literal("chromium", { error: "Only Chromium is supported for Web views" });
const preset = z.enum(["desktop", "mobile"]);
const locale = z
  .string()
  .min(2)
  .max(64)
  .refine((value) => {
    try {
      return Intl.getCanonicalLocales(value).length === 1;
    } catch {
      return false;
    }
  }, "Expected a valid BCP 47 locale");
const device = {
  browser,
  preset,
  viewport: size,
  userAgent: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[\x20-\x7E]+$/),
  hasTouch: z.boolean(),
  isMobile: z.boolean(),
  locale,
  colorScheme: z.enum(["light", "dark"]),
  deviceScaleFactor: z.number().finite().min(1).max(3),
};
export const webDeviceSchema = z.strictObject(device).partial();
export const observedWebDeviceSchema = z.strictObject({
  ...device,
  viewport: z.strictObject({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  version: nonblank,
});
export type ObservedWebDevice = z.infer<typeof observedWebDeviceSchema>;
export const observedWebViewSchema = z.strictObject({
  actor: idSchema,
  view: idSchema,
  device: observedWebDeviceSchema,
});
export type ObservedWebView = z.infer<typeof observedWebViewSchema>;

const exactOrigin = z.url().refine((value) => {
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value;
}, "Expected an exact HTTP(S) origin without a trailing slash");
export const webPopupSchema = z
  .strictObject({
    allowedOrigins: z.array(exactOrigin).min(1).max(8),
    callbackOrigin: exactOrigin.optional(),
  })
  .refine((value) => !value.callbackOrigin || value.allowedOrigins.includes(value.callbackOrigin), {
    path: ["callbackOrigin"],
    message: "Callback origin must appear in allowedOrigins",
  });
export type WebPopupPolicy = z.infer<typeof webPopupSchema>;

export function unsupportedWebStorage(state: Record<string, unknown>): boolean {
  const hasUnsupported = (value: unknown) =>
    value !== null &&
    typeof value === "object" &&
    ("indexedDB" in value || "sessionStorage" in value);
  return (
    hasUnsupported(state) || (Array.isArray(state.origins) && state.origins.some(hasUnsupported))
  );
}

const scope = { view: idSchema.optional() };
const observationScope = z.enum(["step", "view"]).default("step");
const within = z
  .string()
  .max(24)
  .regex(/^(?:\d+(?:\.\d+)?)(?:ms|s|m|h)$/)
  .refine((value) => {
    const amount = parseFloat(value);
    const multiplier = value.endsWith("ms")
      ? 1
      : value.endsWith("s")
        ? 1_000
        : value.endsWith("m")
          ? 60_000
          : 3_600_000;
    return amount > 0 && amount * multiplier <= 2_147_483_647;
  }, "Expected a positive duration up to 2147483647ms");
export const webEvidenceParameters = {
  "web.trace": z.strictObject({
    ...scope,
    scope: observationScope,
    operation: z.enum([...webToolNames, "web_callback"]),
    outcome: z.enum(["passed", "failed"]).default("passed"),
    within: within.optional(),
  }),
  "web.network": z.strictObject({
    ...scope,
    scope: observationScope,
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]),
    path: z
      .string()
      .startsWith("/")
      .max(512)
      .regex(/^\/[^?#\s]*$/),
    status: z.number().int().min(100).max(599),
    within: within.optional(),
  }),
  "web.visual": z.strictObject({
    ...scope,
    baseline: identifier,
    maxDiffRatio: z.number().finite().min(0).max(1).default(0),
    mask: z.array(selector).max(20).default([]),
  }),
  "web.a11y": z.strictObject({
    ...scope,
    tags: z
      .array(z.enum(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]))
      .min(1)
      .max(6)
      .default(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]),
    exemptions: z
      .array(
        z.strictObject({
          rule: identifier,
          target: selector,
          reason: nonblank,
        })
      )
      .max(30)
      .default([]),
  }),
};
export const webEvidenceConditionSchema = z.discriminatedUnion("type", [
  webEvidenceParameters["web.trace"].extend({ type: z.literal("web.trace") }),
  webEvidenceParameters["web.network"].extend({ type: z.literal("web.network") }),
  webEvidenceParameters["web.visual"].extend({ type: z.literal("web.visual") }),
  webEvidenceParameters["web.a11y"].extend({ type: z.literal("web.a11y") }),
]);
export type WebEvidenceCondition = z.infer<typeof webEvidenceConditionSchema>;

export const visualBaselineKeySchema = z.strictObject({
  caseId: idSchema,
  caseRevision: digest,
  check: identifier,
  environment: idSchema.max(128),
  device: observedWebDeviceSchema,
});
export const visualBaselineManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  key: visualBaselineKeySchema,
  version: z.number().int().positive(),
  sha256: digest,
  updatedBy: nonblank,
  reason: nonblank,
  sourceAttempt: idSchema,
});
export const MAX_VISUAL_PNG_BYTES = 3_000_000;
export const visualInputSchema = z.strictObject({
  key: visualBaselineKeySchema,
  attemptId: idSchema,
  baseline: z
    .strictObject({
      manifest: visualBaselineManifestSchema,
      png: z.base64().max(Math.ceil(MAX_VISUAL_PNG_BYTES / 3) * 4),
    })
    .optional(),
});
export type VisualBaselineKey = z.infer<typeof visualBaselineKeySchema>;
export type VisualInput = z.infer<typeof visualInputSchema>;
