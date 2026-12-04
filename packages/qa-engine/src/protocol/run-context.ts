import { z } from "zod";

const label = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((value) =>
    Array.from(value).every((char) => char.charCodeAt(0) >= 32 && char !== "\u007f")
  );
const externalUrl = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash;
  }, "use an HTTP(S) URL without credentials, query or fragment");
const revision = z.string().regex(/^[a-f0-9]{40,64}$/);
const hexId = (length: number) =>
  z
    .string()
    .length(length)
    .regex(/^[a-f0-9]+$/)
    .refine((id) => /[1-9a-f]/.test(id));

export const runContextSchema = z.strictObject({
  device: label.optional(),
  ci: z
    .strictObject({
      pipeline: label.optional(),
      task: label.optional(),
      runId: label.optional(),
      runUrl: externalUrl.optional(),
    })
    .optional(),
  build: z
    .strictObject({
      id: label.optional(),
      url: externalUrl.optional(),
    })
    .optional(),
  correlation: z
    .strictObject({
      traceId: hexId(32).optional(),
      spanId: hexId(16).optional(),
      requestId: label.optional(),
    })
    .optional(),
  productPr: z
    .strictObject({
      url: externalUrl,
      base: label.optional(),
      head: label.optional(),
      revision: revision.optional(),
    })
    .optional(),
  qa: z
    .strictObject({
      issue: externalUrl.optional(),
      pr: externalUrl.optional(),
    })
    .optional(),
  defects: z
    .array(
      z.strictObject({
        url: externalUrl,
        acceptance: z.array(label).min(1),
      })
    )
    .max(100)
    .optional(),
});
export type RunContext = z.infer<typeof runContextSchema>;
