import { createHmac, timingSafeEqual } from "node:crypto";
import { providerIdSchema, type NotificationProvider } from "@corvo/qa-engine";

const timestampPattern = /^\d{1,12}$/;
const signaturePattern = /^v1=([a-f0-9]{64})$/;
const freshnessSeconds = 300;

function sign(secret: string, timestamp: string, body: string | Uint8Array): Buffer {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest();
}

/** Check the raw request body before parsing it, then deduplicate the signed event ID. */
export function verifyWebhookSignature(input: {
  secret: string;
  timestamp: string;
  signature: string;
  body: string | Uint8Array;
  now?: number;
}): boolean {
  const match = signaturePattern.exec(input.signature);
  const now = input.now ?? Date.now();
  if (
    !match ||
    !timestampPattern.test(input.timestamp) ||
    !Number.isFinite(now) ||
    Math.abs(Math.floor(now / 1000) - Number(input.timestamp)) > freshnessSeconds
  )
    return false;
  return timingSafeEqual(
    sign(input.secret, input.timestamp, input.body),
    Buffer.from(match[1], "hex")
  );
}

export function createWebhookNotification(options: {
  id?: string;
  url: string;
  secret: string;
  fetch?: typeof fetch;
}): NotificationProvider {
  const id = providerIdSchema.parse(options.id ?? "webhook");
  let endpoint: URL;
  try {
    endpoint = new URL(options.url);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash)
      throw new Error();
    if (typeof options.secret !== "string" || Buffer.byteLength(options.secret) < 32)
      throw new Error();
  } catch {
    throw new Error("Invalid QA webhook configuration");
  }
  const secret = options.secret;
  const fetcher = options.fetch ?? fetch;
  return {
    id,
    async deliver(event, signal) {
      try {
        const body = JSON.stringify(event);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const response = await fetcher(endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "X-Open-QA-Timestamp": timestamp,
            "X-Open-QA-Signature": `v1=${sign(secret, timestamp, body).toString("hex")}`,
          },
          body,
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error();
      } catch {
        throw new Error("QA webhook delivery failed");
      }
    },
  };
}
