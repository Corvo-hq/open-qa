import { isDeepStrictEqual } from "node:util";
import type { JsonObject, ExpectResult } from "@corvo/qa-engine/protocol";
import { z } from "zod";
import { redactExpectEvidence } from "./expect-evidence";
import type { ToolOutput } from "./surface-adapter";
import { fitsJson } from "./tool-limits";

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;
export const systemTimeoutMs = 10000;
export const systemLimitBytes = 1024 * 1024;
export const conditionContext = { view: z.string().optional(), within: z.string().optional() };
export const equal = isDeepStrictEqual;

const failureReasons = {
  result_too_large: "System result exceeds 1 MiB",
  rate_limited: "System backend rate limit exceeded (HTTP 429)",
  backend_failed: "System backend request failed",
  invalid_json: "Response is not valid JSON",
  url_forbidden: "HTTP URL is outside the allowed origins",
  row_limit: "DB result exceeds 1000 rows; add LIMIT",
} as const;
export class SystemReadError extends Error {
  constructor(readonly code: keyof typeof failureReasons) {
    super(failureReasons[code]);
  }
}
export function systemFailure(error: unknown): ExpectResult | undefined {
  if (!(error instanceof SystemReadError)) return undefined;
  return {
    passed: false,
    reason: failureReasons[error.code],
    evidence: {
      failure: error.code,
      ...(!["backend_failed", "invalid_json"].includes(error.code) && { invalid: true }),
    },
  };
}
export function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new SystemReadError("invalid_json");
  }
}

export function fullEvidence(data: JsonObject, secrets: readonly string[] = []): JsonObject {
  const safe = redactExpectEvidence(data, secrets, { full: true }) as JsonObject;
  if (!fitsJson(safe, systemLimitBytes)) throw new SystemReadError("result_too_large");
  return safe;
}
export function systemOutput(data: JsonObject, secrets: readonly string[] = []): ToolOutput {
  const evidence = fullEvidence(data, secrets);
  let truncated = false;
  const preview = (value: JsonObject[string]): JsonObject[string] => {
    if (typeof value === "string") {
      truncated ||= value.length > 1000;
      return value.slice(0, 1000);
    }
    if (Array.isArray(value)) {
      truncated ||= value.length > 20;
      return value.slice(0, 20).map(preview);
    }
    if (value !== null && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, preview(child)]));
    return value;
  };
  const dataPreview = preview(evidence) as JsonObject;
  return {
    evidence,
    data: fitsJson(dataPreview, 48 * 1024)
      ? { ...dataPreview, truncated }
      : { text: JSON.stringify(dataPreview).slice(0, 12000), truncated: true },
  };
}
export function checked(passed: boolean, evidence: JsonObject): ExpectResult {
  return {
    passed,
    ...(!passed && { reason: "System expectation did not match" }),
    evidence: fullEvidence(evidence),
  };
}
export function invalidSystemExpectation(): ExpectResult {
  return { passed: false, reason: "Invalid system expectation", evidence: { invalid: true } };
}
export function requestSignal(signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(systemTimeoutMs)]);
}
export async function readBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > systemLimitBytes) throw new SystemReadError("result_too_large");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}
export async function readJson(response: Response): Promise<JsonObject[string]> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new SystemReadError(response.status === 429 ? "rate_limited" : "backend_failed");
  }
  return z.json().parse(parseJsonBody(await readBody(response)));
}
