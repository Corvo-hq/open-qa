import type { AgentImage } from "./ports/agent";
import {
  evidenceImageSchema,
  MAX_ASSESSMENT_IMAGES,
  MAX_ASSESSMENT_IMAGE_BYTES,
  type JsonObject,
} from "./protocol";

// Extract pixels before text redaction, size checks or persistence. The numbered
// catalog in the text request binds attachments to their original actor/step.
export function prepareVisualEvidence(request: JsonObject, enabled: boolean) {
  const images: AgentImage[] = [];
  function bundle(value: JsonObject): JsonObject {
    if (!Array.isArray(value.screenshots)) return value;
    return {
      ...value,
      screenshots: value.screenshots.map((raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
        const { image, ...catalog } = raw;
        if (!image) return catalog;
        if (!enabled) return { ...catalog, omitted: "screenshots disabled" };
        const parsed = evidenceImageSchema.safeParse(image);
        if (!parsed.success) return { ...catalog, omitted: "invalid or oversized image" };
        const { data, ...metadata } = parsed.data;
        const bytes = Buffer.byteLength(data, "base64");
        if (
          !/^[A-Za-z0-9+/]*={0,2}$/.test(data) ||
          data.length % 4 !== 0 ||
          !bytes ||
          bytes > MAX_ASSESSMENT_IMAGE_BYTES
        )
          return { ...catalog, omitted: "invalid or oversized image" };
        if (images.length >= MAX_ASSESSMENT_IMAGES)
          return { ...catalog, omitted: `image count limit (${MAX_ASSESSMENT_IMAGES})` };
        images.push({ data, mimeType: parsed.data.mimeType });
        return { ...catalog, image: { ...metadata, bytes }, attachment: images.length };
      }),
    };
  }
  const evidence = request.evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence))
    return { request, images };
  const prepared = Array.isArray(evidence.steps)
    ? {
        ...evidence,
        steps: evidence.steps.map((step) => {
          if (!step || typeof step !== "object" || Array.isArray(step)) return step;
          const data = step.evidence;
          return data && typeof data === "object" && !Array.isArray(data)
            ? { ...step, evidence: bundle(data) }
            : step;
        }),
      }
    : bundle(evidence);
  return { request: { ...request, evidence: prepared }, images };
}

export function evidenceImageCount(evidence: { screenshots?: unknown[] }): number {
  return (
    evidence.screenshots?.filter((s) => s && typeof s === "object" && "image" in s && s.image)
      .length ?? 0
  );
}

// A text-only retry must not claim its former numbered attachments were sent.
export function omitImageAttachments(input: JsonObject): JsonObject {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [
        key,
        key === "screenshots" && Array.isArray(child)
          ? child.map((shot) => {
              if (!shot || typeof shot !== "object" || !("attachment" in shot)) return shot;
              const { attachment: _attachment, image: _image, ...catalog } = shot;
              return { ...catalog, omitted: "model does not support images" };
            })
          : walk(child),
      ])
    );
  };
  return walk(input) as JsonObject;
}
