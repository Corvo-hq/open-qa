import { createHmac } from "node:crypto";
import type { NotificationEvent } from "@corvo/qa-engine";
import { afterEach, expect, it, vi } from "vitest";
import { createWebhookNotification, verifyWebhookSignature } from "./webhook-notification";

const url = "https://example.test/private-destination?key=private-query";
const secret = "synthetic-webhook-secret-for-testing";
const now = 1_800_000_000_000;
const event: NotificationEvent = {
  version: 1,
  id: "receipt-id",
  kind: "flow.failed",
  project: "demo",
  batch: "batch-1",
  flows: [{ flow: "首頁", run: "run-1", verdict: "failed", quarantined: false, links: {} }],
};

afterEach(() => vi.restoreAllMocks());

it("signs the raw UTF-8 JSON, binds its timestamp and refuses stale or modified requests", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(new Response(null, { status: 204 }));
  await createWebhookNotification({ url, secret, fetch }).deliver(
    event,
    new AbortController().signal
  );
  const [endpoint, request] = fetch.mock.calls[0];
  const body = new TextEncoder().encode(JSON.stringify(event));
  const timestamp = "1800000000";
  const signature = `v1=${createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`;
  expect(String(endpoint)).toBe(url);
  expect(request).toMatchObject({
    method: "POST",
    redirect: "error",
    body: JSON.stringify(event),
    signal: expect.any(AbortSignal),
    headers: {
      "Content-Type": "application/json",
      "X-Open-QA-Timestamp": timestamp,
      "X-Open-QA-Signature": signature,
    },
  });
  const requestSignature = { body, timestamp, signature, secret, now };
  expect(verifyWebhookSignature(requestSignature)).toBe(true);
  expect(verifyWebhookSignature({ ...requestSignature, now: now + 301_000 })).toBe(false);
  expect(verifyWebhookSignature({ ...requestSignature, now: now - 301_000 })).toBe(false);
  expect(verifyWebhookSignature({ ...requestSignature, timestamp: "1799999999" })).toBe(false);
  expect(
    verifyWebhookSignature({
      ...requestSignature,
      body: JSON.stringify({ ...event, id: "different" }),
    })
  ).toBe(false);
  expect(verifyWebhookSignature({ ...requestSignature, signature: "v1=bad" })).toBe(false);
});

it("bounds delivery and exposes only a generic failure", async () => {
  const controller = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    await new Promise<void>((resolve) =>
      init!.signal!.addEventListener("abort", () => resolve(), { once: true })
    );
    throw new Error(`${url} ${secret}`);
  });
  const delivery = createWebhookNotification({ url, secret, fetch }).deliver(
    event,
    controller.signal
  );
  const error = await delivery.catch((failure: unknown) => failure);
  expect(error).toMatchObject({ message: "QA webhook delivery failed" });
  expect(error).not.toHaveProperty("cause");
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(controller.signal.aborted).toBe(false);
  expect(() =>
    createWebhookNotification({ url: "https://user:private@example.test/", secret })
  ).toThrow("Invalid QA webhook configuration");
  expect(() => createWebhookNotification({ url, secret: "short" })).toThrow(
    "Invalid QA webhook configuration"
  );
}, 8_000);
