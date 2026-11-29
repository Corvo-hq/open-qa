import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export const discordId = z.string().regex(/^\d{1,20}$/);
const failures = {
  discord_forbidden: "Discord observer cannot read this channel",
  discord_rate_limited: "Discord observer is rate limited",
  discord_unavailable: "Discord observer is unavailable",
  discord_timeout: "Discord observer request timed out",
  discord_invalid_response: "Invalid Discord response",
  discord_response_too_large: "Discord response is too large",
  discord_not_found: "A unique URL button is required; read the channel first",
} as const;
export class DiscordObserverError extends Error {
  constructor(
    readonly code: keyof typeof failures,
    message: string = failures[code]
  ) {
    super(message);
  }
}
export function retryableDiscordError(error: unknown): error is DiscordObserverError {
  return (
    error instanceof DiscordObserverError &&
    ["discord_rate_limited", "discord_unavailable", "discord_timeout"].includes(error.code)
  );
}
const text = z.string().max(16000);
const button = z.object({
  type: z.number(),
  style: z.number().optional(),
  label: text.optional(),
  url: text.optional(),
});
const message = z.object({
  id: discordId,
  channel_id: discordId,
  author: z.object({ id: discordId, username: text, global_name: text.nullish() }),
  timestamp: text,
  content: text,
  message_reference: z.object({ message_id: discordId.optional() }).optional(),
  embeds: z
    .array(
      z.object({
        title: text.optional(),
        description: text.optional(),
        fields: z
          .array(z.object({ name: text, value: text }))
          .max(25)
          .optional(),
        footer: z.object({ text }).optional(),
      })
    )
    .max(10)
    .default([]),
  components: z
    .array(z.object({ type: z.number(), components: z.array(button).max(5).optional() }))
    .max(5)
    .default([]),
});
export interface DiscordMessage {
  id: string;
  author: string;
  authorId: string;
  time: string;
  content: string;
  replyTo?: string;
  embeds: {
    title?: string;
    description?: string;
    fields?: { name: string; value: string }[];
    footer?: string;
  }[];
  buttons: { label: string; link: boolean; url?: string }[];
}
function linkUrl(value?: string): string | undefined {
  try {
    const url = new URL(value ?? "");
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
      return url.href;
  } catch {
    /* Unsupported buttons remain visible but cannot navigate. */
  }
  return undefined;
}
export class DiscordApi {
  private notBefore = 0;
  constructor(
    private readonly token: string,
    private readonly transport: typeof fetch = fetch
  ) {}
  async read(channel: string, signal?: AbortSignal): Promise<DiscordMessage[]> {
    if (!discordId.safeParse(channel).success) throw new Error("Invalid Discord channel");
    const bounded = AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]);
    try {
      return await this.readMessages(channel, bounded);
    } catch (error) {
      signal?.throwIfAborted();
      if (bounded.aborted)
        throw new DiscordObserverError(
          this.notBefore > Date.now() ? "discord_rate_limited" : "discord_timeout"
        );
      if (error instanceof DiscordObserverError) throw error;
      throw new DiscordObserverError("discord_unavailable");
    }
  }
  private async readMessages(channel: string, bounded: AbortSignal): Promise<DiscordMessage[]> {
    while (this.notBefore > Date.now())
      await delay(Math.min(this.notBefore - Date.now(), 10000), undefined, { signal: bounded });
    const response = await this.transport(
      `https://discord.com/api/v10/channels/${channel}/messages?limit=100`,
      {
        method: "GET",
        redirect: "error",
        headers: { authorization: `Bot ${this.token}` },
        signal: bounded,
      }
    );
    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      this.notBefore =
        Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000);
      await response.body?.cancel();
      throw new DiscordObserverError("discord_rate_limited");
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new DiscordObserverError(
        response.status === 401 || response.status === 403
          ? "discord_forbidden"
          : "discord_unavailable"
      );
    }
    const reader = response.body?.getReader();
    if (!reader) throw new DiscordObserverError("discord_invalid_response");
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        bounded.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 2_000_000) throw new DiscordObserverError("discord_response_too_large");
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel();
    }
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new DiscordObserverError("discord_invalid_response");
    }
    const parsed = z.array(message).max(100).safeParse(raw);
    if (!parsed.success || parsed.data.some((item) => item.channel_id !== channel))
      throw new DiscordObserverError("discord_invalid_response");
    return parsed.data
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      .map((item) => ({
        id: item.id,
        author: item.author.global_name ?? item.author.username,
        authorId: item.author.id,
        time: item.timestamp,
        content: item.content,
        replyTo: item.message_reference?.message_id,
        embeds: item.embeds.map(({ footer, ...embed }) => ({
          ...embed,
          ...(footer ? { footer: footer.text } : {}),
        })),
        buttons: item.components
          .flatMap((row) => row.components ?? [])
          .filter((entry) => entry.type === 2 && entry.label)
          .map((entry) => {
            const url = entry.style === 5 ? linkUrl(entry.url) : undefined;
            return { label: entry.label!, link: !!url, ...(url ? { url } : {}) };
          }),
      }));
  }
}
