import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { jsonObjectSchema } from "@corvo/qa-engine/protocol";

export const telegramMessageSchema = z.object({
  message_id: z.number().int(),
  date: z.number(),
  edit_date: z.number().optional(),
  chat: z.object({ id: z.number().int(), type: z.string() }),
  from: z
    .object({
      id: z.number().int(),
      is_bot: z.boolean().optional(),
      username: z.string().optional(),
      first_name: z.string().optional(),
    })
    .optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: z
    .array(
      z.object({
        type: z.string(),
        offset: z.number().int().nonnegative(),
        length: z.number().int().nonnegative(),
        url: z.string().optional(),
      })
    )
    .optional(),
  caption_entities: z
    .array(
      z.object({
        type: z.string(),
        offset: z.number().int().nonnegative(),
        length: z.number().int().nonnegative(),
        url: z.string().optional(),
      })
    )
    .optional(),
  rich_message: z.object({ blocks: z.array(jsonObjectSchema).max(200) }).optional(),
  reply_to_message: z.object({ message_id: z.number().int() }).optional(),
  reply_markup: z
    .object({
      inline_keyboard: z.array(
        z.array(
          z.object({
            text: z.string(),
            url: z.string().optional(),
            callback_data: z.string().optional(),
          })
        )
      ),
    })
    .optional(),
});
export type TelegramMessage = z.infer<typeof telegramMessageSchema>;
const updateSchema = z.object({
  update_id: z.number().int().nonnegative(),
  message: telegramMessageSchema.optional(),
  edited_message: telegramMessageSchema.optional(),
});
const envelopeSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.number().optional(),
  description: z.string().optional(),
  parameters: z
    .object({ retry_after: z.number().int().positive().max(86400).optional() })
    .optional(),
});
export interface TelegramApiOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  retry?: (method: string, seconds: number) => void;
}
type TelegramFailure =
  | "unauthorized"
  | "conflict_webhook_or_poller"
  | "chat_not_found"
  | "timeout"
  | "bad_response"
  | "request_failed";
export class TelegramApiError extends Error {
  constructor(
    readonly reason: TelegramFailure = "request_failed",
    readonly code?: number
  ) {
    super(`env: Telegram ${reason}${code === undefined ? "" : ` (${code})`}`);
  }
}
export class TelegramApi {
  private offset = 0;
  private readonly request;
  private readonly sleep;
  constructor(
    private readonly token: string,
    private readonly options: TelegramApiOptions = {}
  ) {
    this.request = options.fetch ?? fetch;
    this.sleep =
      options.sleep ??
      (async (ms, signal) => {
        await delay(ms, undefined, { signal });
      });
  }
  async call(
    method: "sendMessage" | "getUpdates" | "getMe" | "getChat",
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<unknown> {
    const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(120_000)]);
    try {
      for (;;) {
        bounded.throwIfAborted();
        const response = await this.request(`https://api.telegram.org/bot${this.token}/${method}`, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal: bounded,
        });
        const body = envelopeSchema.parse(await response.json());
        if (body.error_code === 429 && body.parameters?.retry_after) {
          this.options.retry?.(method, body.parameters.retry_after);
          await this.sleep(body.parameters.retry_after * 1000, bounded);
          continue;
        }
        if (!response.ok || !body.ok) {
          const code = body.error_code ?? response.status;
          const reason =
            code === 401
              ? "unauthorized"
              : code === 409
                ? "conflict_webhook_or_poller"
                : code === 400 && body.description?.toLowerCase().includes("chat not found")
                  ? "chat_not_found"
                  : "request_failed";
          throw new TelegramApiError(reason, code);
        }
        return body.result;
      }
    } catch (error) {
      // Transport errors contain the credential-bearing request URL. Never forward raw text.
      if (error instanceof TelegramApiError) throw error;
      if (bounded.aborted) throw new TelegramApiError("timeout");
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        throw new TelegramApiError("bad_response");
      throw new TelegramApiError();
    }
  }
  private parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);
    if (!result.success) throw new TelegramApiError("bad_response");
    return result.data;
  }
  async me(signal?: AbortSignal) {
    return this.parse(
      z.object({ id: z.number().int(), username: z.string() }),
      await this.call("getMe", {}, signal)
    );
  }
  async chat(username: string, signal?: AbortSignal) {
    return this.parse(
      z.object({ id: z.number().int() }),
      await this.call("getChat", { chat_id: username }, signal)
    );
  }
  async send(
    chatId: number | string,
    text: string,
    replyTo?: number,
    signal?: AbortSignal
  ): Promise<TelegramMessage> {
    return this.parse(
      telegramMessageSchema,
      await this.call(
        "sendMessage",
        {
          chat_id: chatId,
          text,
          ...(replyTo === undefined ? {} : { reply_parameters: { message_id: replyTo } }),
        },
        signal
      )
    );
  }
  async updates(signal?: AbortSignal) {
    const updates = this.parse(
      z.array(updateSchema).max(100),
      await this.call(
        "getUpdates",
        { offset: this.offset, timeout: 0, allowed_updates: ["message", "edited_message"] },
        signal
      )
    );
    for (const update of updates) this.offset = Math.max(this.offset, update.update_id + 1);
    return updates;
  }
  async drain(signal?: AbortSignal) {
    for (let i = 0; i < 100; i++) {
      if ((await this.updates(signal)).length === 0) return;
      signal?.throwIfAborted();
    }
    throw new TelegramApiError();
  }
}
