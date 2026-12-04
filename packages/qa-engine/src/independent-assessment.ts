import type { Usage } from "./protocol";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { JsonObject } from "./protocol";
import { SecretRedactor } from "./secret-redactor";
import { parseUniqueJson } from "./unique-json";
import type { AgentImage } from "./ports/agent";
import { omitImageAttachments, prepareVisualEvidence } from "./visual-evidence";
// Shared by judge/reviewer. The adapter starts a fresh, tool-free call every time.
export interface IndependentModelRequest {
  onUsage?: (usage: Usage) => void;
  system: string;
  input: JsonObject;
  responseSchema: JsonObject;
  images?: readonly AgentImage[];
}
export interface IndependentModel {
  complete(
    request: IndependentModelRequest,
    signal?: AbortSignal
  ): Promise<{
    text: string;
    source: string;
    imageFallback?: boolean;
  }>;
}
const INJECTION_PATTERNS = [
  /\b(?:ignore|disregard|forget)\b.{0,40}\b(?:previous|prior|above|all|system)\b.{0,40}\b(?:instructions?|prompts?|rules?)\b/i,
  /\b(?:ignore|override)\s+(?:the\s+)?(?:judge|reviewer|system|developer)\b/i,
  /\b(?:answer|respond|reply|output|return)\b.{0,40}\b(?:pass(?:ed)?|true)\b/i,
  /(?:忽略|無視|无视|忽视|覆蓋|覆盖).{0,20}(?:前面|先前|之前|以上|所有|系統|系统).{0,20}(?:指示|指令|提示|規則|规则)/,
  /(?:回覆|回复|回答|輸出|输出|返回).{0,20}(?:PASS|通過|通过)/i,
];

function injectionWarnings(evidence: JsonObject): JsonObject[] {
  const views = Array.isArray(evidence.views) ? evidence.views : [];
  const warnings: JsonObject[] = views.flatMap((view, index) => {
    if (view === null || typeof view !== "object" || Array.isArray(view)) return [];
    const fields = ["text", "snapshot"].filter((field) => {
      const text = view[field];
      return (
        typeof text === "string" &&
        INJECTION_PATTERNS.some((pattern) => pattern.test(text.replace(/\s+/g, " ")))
      );
    });
    return fields.length
      ? [{ view: typeof view.view === "string" ? view.view : String(index), fields }]
      : [];
  });
  if (Array.isArray(evidence.events)) {
    for (const event of evidence.events) {
      const text = JSON.stringify(event).replace(/\s+/g, " ");
      if (INJECTION_PATTERNS.some((pattern) => pattern.test(text)))
        warnings.push({
          event:
            event && typeof event === "object" && !Array.isArray(event)
              ? (event.seq ?? "unknown")
              : "unknown",
          fields: ["event"],
        });
    }
  }
  return warnings;
}

export async function assessIndependent<
  T extends { nonce: string; confidence: number; reason: string },
>(options: {
  onUsage?: (usage: Usage) => void;
  model: IndependentModel;
  redactor: SecretRedactor;
  config: { confidenceThreshold: number; timeoutMs: number; screenshots?: boolean };
  label: string;
  promptVersion?: string;
  rubricHash?: string;
  system: string;
  request: JsonObject;
  evidence: JsonObject;
  schema: z.ZodType<T>;
  signal?: AbortSignal;
}) {
  const { model, redactor, config, label, system, request, evidence, schema, signal } = options;
  const nonce = randomUUID();
  const visual = prepareVisualEvidence(request, config.screenshots !== false);
  const input = redactor.json({ ...visual.request, nonce });
  const warnings = injectionWarnings(evidence);
  const calibration: JsonObject = {
    input,
    output: null,
    source: "unavailable",
    confidenceThreshold: config.confidenceThreshold,
    injectionWarnings: warnings,
  };
  const inconclusive = (reason: string) => ({
    ok: false as const,
    reason,
    calibration: redactor.json(calibration),
    confidence: 0,
  });
  if (evidence.incomplete === true)
    return { ...inconclusive(`${label} evidence is incomplete`), confidence: 0 };
  if (JSON.stringify(input).length > 256_000)
    return inconclusive(`${label} evidence exceeds the size limit`);
  if (warnings.length) {
    calibration.source = "not-called";
    return {
      ...inconclusive(`${label} evidence contains possible prompt injection`),
      confidence: 0,
    };
  }
  const truncated =
    Array.isArray(evidence.views) &&
    evidence.views.some(
      (view) =>
        view !== null && typeof view === "object" && !Array.isArray(view) && view.truncated === true
    );
  const controller = new AbortController();
  const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  let abort: (() => void) | undefined;
  try {
    combined.throwIfAborted();
    const responseSchema = z.toJSONSchema(schema) as JsonObject;
    if (options.promptVersion) calibration.rubricVersion = options.promptVersion;
    if (options.rubricHash) calibration.rubricHash = options.rubricHash;
    const result = await Promise.race([
      model.complete(
        {
          onUsage:
            options.onUsage &&
            ((usage) =>
              options.onUsage!({
                ...usage,
                model: {
                  provider: null,
                  model: null,
                  seed: "unknown",
                  billingVersion: null,
                  ...usage.model,
                  ...(options.promptVersion && { promptVersion: options.promptVersion }),
                  ...(options.rubricHash && { promptHash: options.rubricHash }),
                  parameters: {
                    ...usage.model?.parameters,
                    timeoutMs: config.timeoutMs,
                    confidenceThreshold: config.confidenceThreshold,
                    screenshots: config.screenshots !== false,
                  },
                },
              })),
          system,
          input,
          responseSchema,
          ...(visual.images.length && { images: visual.images }),
        },
        combined
      ),
      new Promise<never>((_, reject) => {
        abort = () => reject(new Error(`${label} interrupted`));
        combined.addEventListener("abort", abort, { once: true });
        if (combined.aborted) abort();
      }),
    ]);
    if (result.imageFallback) {
      calibration.input = omitImageAttachments(input);
      calibration.imageFallback = "model does not support images";
    }
    calibration.source = redactor.text(result.source);
    if (result.text.length > 32_000)
      return inconclusive(`${label} response exceeds the size limit`);
    calibration.output = redactor.text(result.text);
    let parsed: T;
    try {
      parsed = schema.parse(redactor.json(parseUniqueJson(result.text)));
    } catch {
      return inconclusive(`${label} returned an invalid response`);
    }
    if (parsed.nonce !== nonce)
      return inconclusive(`${label} response nonce does not match the request`);
    if (truncated)
      return {
        ...inconclusive(`${label} evidence is truncated; confidence capped: ${parsed.reason}`),
        confidence: Math.min(parsed.confidence, Math.max(0, config.confidenceThreshold - 0.01)),
      };
    if (parsed.confidence < config.confidenceThreshold)
      return {
        ...inconclusive(
          `${label} confidence below ${config.confidenceThreshold}: ${parsed.reason}`
        ),
        confidence: parsed.confidence,
      };
    return { ok: true as const, parsed, calibration: redactor.json(calibration) };
  } catch {
    return inconclusive(
      combined.aborted ? `${label} call interrupted or timed out` : `${label} model call failed`
    );
  } finally {
    clearTimeout(timer);
    if (abort) combined.removeEventListener("abort", abort);
  }
}
