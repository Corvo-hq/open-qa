import { z } from "zod";

export const screenUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname === "/watch"
  );
});
export const screenAccessSchema = z.strictObject({
  url: screenUrlSchema,
  token: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ScreenAccess = z.infer<typeof screenAccessSchema>;
export const screenResponseSchema = z.strictObject({ available: z.boolean() });
export const screenFramesSchema = z
  .array(
    z.strictObject({
      view: z.string().max(128),
      masked: z.boolean().optional(),
      png: z.string().max(2 * 1_048_576),
    })
  )
  .max(6);

export async function readScreenFrames(access: ScreenAccess, signal: AbortSignal) {
  const selected = screenAccessSchema.safeParse(access);
  if (!selected.success) throw new Error("Invalid private screen access");
  try {
    const response = await fetch(`${selected.data.url}/frames`, {
      headers: { Authorization: `Bearer ${selected.data.token}` },
      redirect: "error",
      cache: "no-store",
      signal,
    });
    if (!response.ok || !response.body) throw new Error("Screen unavailable");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16 * 1_048_576) throw new Error("Screen response exceeds size limit");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    return screenFramesSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw new Error("Screen unavailable or access expired");
  }
}
