import { z } from "zod";
import { trustedRequest } from "./security.mjs";
export const executionRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("review"),
    flowId: z.string().regex(/^[a-f0-9]{64}$/),
    target: z.string().min(1).max(128),
  }),
  z.strictObject({
    action: z.literal("start"),
    ticket: z.uuid(),
    key: z.uuid(),
    accepted: z.boolean(),
  }),
  z.strictObject({
    action: z.enum(["status", "stop"]),
    runId: z.string().regex(/^run_[a-f0-9-]{36}$/),
  }),
]);
export function allowsExecution(request: Request, port: number) {
  const h = request.headers,
    site = h.get("sec-fetch-site");
  return (
    request.method === "POST" &&
    trustedRequest(h.get("host"), h.get("origin"), site, port) &&
    h.get("origin") === `http://127.0.0.1:${port}` &&
    (!site || site === "same-origin") &&
    h.get("content-type")?.split(";")[0].trim() === "application/json" &&
    Number(h.get("content-length") ?? 0) <= 2048
  );
}
export async function readBoundedJson(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2048) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString()) as unknown;
}

export async function readExecutionRequest(request: Request) {
  return executionRequest.parse(await readBoundedJson(request));
}
