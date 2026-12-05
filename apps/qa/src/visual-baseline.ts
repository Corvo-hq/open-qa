import { createHash } from "node:crypto";
import { ArtifactReader, hasCode } from "@corvo/qa-inspect/server";
import {
  MAX_VISUAL_PNG_BYTES,
  visualBaselineKeySchema,
  visualBaselineManifestSchema,
  type VisualBaselineKey,
  type VisualInput,
} from "@corvo/qa-engine/protocol";

/** The reader is scoped to the selected consumer checkout's QA directory. */
export async function readVisualBaseline(
  root: string,
  candidate: Pick<VisualInput, "key" | "attemptId">,
  signal: AbortSignal
): Promise<VisualInput> {
  const key = visualBaselineKeySchema.parse(candidate.key);
  const canonical = JSON.stringify(key);
  const path = visualBaselinePath(key);
  const reader = new ArtifactReader(root);
  signal.throwIfAborted();
  let raw: Buffer;
  try {
    raw = await reader.read(`${path}.json`, 16_384);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return { ...candidate, key };
    throw new Error("Visual baseline manifest could not be read", { cause: error });
  }
  try {
    const manifest = visualBaselineManifestSchema.parse(JSON.parse(raw.toString("utf8")));
    if (JSON.stringify(manifest.key) !== canonical) throw new Error("Baseline key mismatch");
    const png = await reader.read(`${path}.png`, MAX_VISUAL_PNG_BYTES);
    if (createHash("sha256").update(png).digest("hex") !== manifest.sha256)
      throw new Error("Baseline digest mismatch");
    signal.throwIfAborted();
    return { ...candidate, key, baseline: { manifest, png: png.toString("base64") } };
  } catch (error) {
    signal.throwIfAborted();
    throw new Error("Visual baseline PNG or manifest is invalid", { cause: error });
  }
}

export function visualBaselinePath(key: VisualBaselineKey): string {
  const parsed = visualBaselineKeySchema.parse(key);
  const fingerprint = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
  return `baselines/web/${parsed.check}/${fingerprint}`;
}
