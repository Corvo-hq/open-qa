import { z } from "zod";

export const gmailCredentialsSchema = z.strictObject({
  clientId: z.string().min(1).max(4096),
  clientSecret: z.string().min(1).max(4096),
  refreshToken: z.string().min(1).max(4096),
});
export type GmailCredentials = z.infer<typeof gmailCredentialsSchema>;
export interface InboxMessage {
  id: string;
  to: string;
  from: string;
  subject: string;
  date: number;
  text: string;
  html: string;
}
const querySchema = z.strictObject({
  to: z.email(),
  from: z.email().optional(),
  afterMs: z.number().nonnegative().finite(),
  metadata: z.boolean().optional(),
});
const partSchema = z.object({
  mimeType: z.string().optional(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
  body: z.object({ data: z.string().optional() }).optional(),
  get parts(): z.ZodOptional<z.ZodArray<typeof partSchema>> {
    return z.array(partSchema).optional();
  },
});
function boundedMime(value: unknown): boolean {
  const pending = [{ value, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (++count > 10000 || item.depth > 30) return false;
    if (item.value && typeof item.value === "object")
      for (const child of Object.values(item.value))
        pending.push({ value: child, depth: item.depth + 1 });
  }
  return true;
}
const messageSchema = z.object({ internalDate: z.string(), payload: partSchema });
const listSchema = z.object({
  messages: z
    .array(z.object({ id: z.string().min(1).max(256) }))
    .max(20)
    .default([]),
});
const endpoint = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const reasons = {
  authorization: "Email authorization failed",
  rate: "Email rate limited",
  unavailable: "Email unavailable",
  invalid: "Email response invalid",
} as const;
export class EmailInboxError extends Error {
  constructor(readonly reason: keyof typeof reasons) {
    super(reasons[reason]);
  }
}

/** Host/stage-only inbox. Provider bodies and credentials never appear in errors. */
export class GmailInbox {
  private token?: { value: string; expires: number };
  private retryAt = 0;
  private readonly checked = new Map<string, InboxMessage | null>();
  constructor(
    private readonly credentials: GmailCredentials,
    private readonly transport: typeof fetch = fetch
  ) {
    if (!gmailCredentialsSchema.safeParse(credentials).success)
      throw new EmailInboxError("authorization");
  }
  private async request(url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    try {
      signal?.throwIfAborted();
      if (Date.now() < this.retryAt) throw new EmailInboxError("rate");
      const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15000)]);
      const response = await this.transport(url, { ...init, redirect: "manual", signal: bounded });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) {
          const seconds = Number(response.headers.get("retry-after") ?? 1);
          this.retryAt = Date.now() + Math.min(60, Math.max(1, seconds || 1)) * 1000;
          throw new EmailInboxError("rate");
        }
        throw new EmailInboxError(
          [401, 403].includes(response.status) ? "authorization" : "unavailable"
        );
      }
      // Bound decoded provider data before parsing MIME or caching it.
      const reader = response.body?.getReader();
      if (!reader) throw new EmailInboxError("invalid");
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        bounded.throwIfAborted();
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 2_000_000) {
          await reader.cancel();
          throw new EmailInboxError("invalid");
        }
        chunks.push(chunk.value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof EmailInboxError) throw error;
      // Provider failures can contain credentials and mail.
      throw new EmailInboxError("unavailable");
    }
  }
  async authorize(signal?: AbortSignal): Promise<string> {
    if (this.token && this.token.expires > Date.now()) return this.token.value;
    const raw = await this.request(
      "https://oauth2.googleapis.com/token",
      {
        method: "POST",
        body: new URLSearchParams({
          client_id: this.credentials.clientId,
          client_secret: this.credentials.clientSecret,
          refresh_token: this.credentials.refreshToken,
          grant_type: "refresh_token",
        }),
      },
      signal
    );
    const parsed = z
      .object({ access_token: z.string().min(1), expires_in: z.number().positive().default(3600) })
      .safeParse(raw);
    if (!parsed.success) throw new EmailInboxError("invalid");
    this.token = {
      value: parsed.data.access_token,
      expires: Date.now() + Math.max(0, parsed.data.expires_in - 60) * 1000,
    };
    return this.token.value;
  }
  async read(input: z.infer<typeof querySchema>, signal?: AbortSignal): Promise<InboxMessage[]> {
    const parsed = querySchema.safeParse(input);
    if (!parsed.success) throw new Error("Invalid inbox query");
    const query = parsed.data;
    const token = await this.authorize(signal);
    const headers = { authorization: `Bearer ${token}` };
    const params = new URLSearchParams({
      q: `to:${query.to}${query.from ? ` from:${query.from}` : ""} after:${Math.floor(query.afterMs / 1000)}`,
      maxResults: "20",
    });
    const list = listSchema.safeParse(
      await this.request(`${endpoint}?${params}`, { headers }, signal)
    );
    if (!list.success) throw new EmailInboxError("invalid");
    const results: InboxMessage[] = [];
    for (const { id } of list.data.messages) {
      signal?.throwIfAborted();
      const key = JSON.stringify([id, query]);
      if (!this.checked.has(key)) {
        const format = query.metadata
          ? "metadata&metadataHeaders=Subject&metadataHeaders=To&metadataHeaders=From"
          : "full";
        const raw = await this.request(
          `${endpoint}/${encodeURIComponent(id)}?format=${format}`,
          { headers },
          signal
        );
        if (!boundedMime(raw)) throw new EmailInboxError("invalid");
        const parsed = messageSchema.safeParse(raw);
        if (!parsed.success) throw new EmailInboxError("invalid");
        const { payload, internalDate } = parsed.data;
        const header = (name: string) =>
          payload.headers.find((field) => field.name.toLowerCase() === name.toLowerCase())?.value ??
          "";
        const exact = (value: string, expected: string) =>
          (/^[^<>]*<([^<>]+)>$/.exec(value)?.[1] ?? value).toLowerCase() === expected.toLowerCase();
        const date = Number(internalDate);
        let message: InboxMessage | null = null;
        if (
          Number.isFinite(date) &&
          date >= query.afterMs &&
          exact(header("To"), query.to) &&
          (!query.from || exact(header("From"), query.from))
        ) {
          const content = { text: "", html: "" };
          const decode = (part: z.infer<typeof partSchema>, depth: number) => {
            if (depth > 20) throw new EmailInboxError("invalid");
            if (part.body?.data && ["text/plain", "text/html"].includes(part.mimeType ?? "")) {
              const key = part.mimeType === "text/html" ? "html" : "text";
              content[key] += Buffer.from(part.body.data, "base64url").toString("utf8");
            }
            for (const child of part.parts ?? []) decode(child, depth + 1);
          };
          decode(payload, 0);
          if (content.text.length + content.html.length > 256000)
            throw new EmailInboxError("invalid");
          message = {
            id,
            date,
            to: query.to,
            from: header("From"),
            subject: header("Subject"),
            ...content,
          };
        }
        this.checked.set(key, message);
        if (this.checked.size > 20) this.checked.delete(this.checked.keys().next().value!);
      }
      const message = this.checked.get(key);
      if (message) results.push(message);
    }
    return results.sort((a, b) => b.date - a.date);
  }
}
