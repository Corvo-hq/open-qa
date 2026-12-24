import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { OpenViewRequest, OpenViewResponse, JsonObject } from "@corvo/qa-engine/protocol";
import type { DriverContext, StageDrivers } from "./drivers";
import { StageError } from "./drivers";
import type {
  SurfaceAdapter,
  ToolCommand,
  ToolContext,
  ToolOutput,
  ViewDriver,
} from "./surface-adapter";
import {
  TelegramApi,
  TelegramApiError,
  type TelegramApiOptions,
  type TelegramMessage,
} from "./telegram-api";
import { esc, messageHtml, messagePlain } from "./telegram-markup";

const filterSchema = z.object({
  from: z.string().optional(),
  contains: z.string().max(16000).optional(),
  reply_to: z.literal("mine").optional(),
  count: z.number().int().positive().max(200).optional(),
});
const base = { view: z.string().min(1) };
interface Conversation {
  actor: string;
  api: TelegramApi;
  token: string;
  chatId: number | string;
  me: { id: number; username: string };
  messages: Map<number, TelegramMessage>;
  mine: Set<number>;
  changed: Map<number, number>;
  sentAfter?: number;
  refreshing?: { work: Promise<void>; signal: AbortSignal };
}
export class TelegramSurface {
  private readonly conversations = new Map<string, Conversation>();
  private readonly tokens = new Set<string>();
  private readonly opening = new Map<string, string>();
  private readonly sends = new Map<string, number[]>();
  private readonly sendQueues = new Map<string, Promise<TelegramMessage>>();
  readonly surface: SurfaceAdapter;
  readonly views: ViewDriver;
  constructor(
    private readonly pages: ViewDriver,
    private readonly render: StageDrivers["renderView"],
    private readonly openPage: StageDrivers["openView"],
    private readonly options: TelegramApiOptions & {
      now?: () => number;
      closeView: StageDrivers["closeView"];
      navigate: (view: string, url: string, context: ToolContext) => Promise<void>;
    }
  ) {
    this.views = {
      list: () => pages.list().filter((view) => this.conversations.has(view.view)),
      observe: (view, context) => pages.observe(view, context),
      snapshot: (view, context) => pages.snapshot(view, context),
      screenshot: (view, context) => pages.screenshot(view, context),
      text: (view, context) => pages.text(view, context),
    };
    this.surface = {
      name: "telegram",
      views: this.views,
      tools: this.tools(),
      expect: this.expect,
    };
  }
  owns(view: string) {
    return this.conversations.has(view);
  }
  forget(view: string) {
    this.conversations.delete(view);
  }
  async open(
    request: Extract<OpenViewRequest, { type: "rendered" }>,
    context: DriverContext
  ): Promise<OpenViewResponse> {
    if (!request.telegram || request.template !== "telegram")
      throw new StageError(400, "telegram_config", "Telegram views require private credentials");
    if (this.conversations.has(request.view) || this.opening.has(request.view))
      throw new StageError(409, "view_exists", "View already exists");
    if (
      [...this.opening.values()].includes(request.telegram.token) ||
      [...this.conversations.values()].some((value) => value.token === request.telegram!.token)
    )
      throw new StageError(409, "telegram_busy", "A QA bot can own only one active view");
    const { token } = request.telegram;
    let { chatId } = request.telegram;
    let opened = false;
    this.opening.set(request.view, token);
    this.tokens.add(token);
    try {
      const api = new TelegramApi(token, {
        ...this.options,
        retry: (method, seconds) =>
          context.emit({
            kind: "console",
            by: "system",
            actor: request.actor,
            view: request.view,
            level: "warning",
            text: `env: Telegram ${method} rate limited; retry_after=${seconds}s`,
          }),
      });
      const me = await api.me(context.signal);
      if (typeof chatId === "string" && chatId.startsWith("@"))
        chatId = (await api.chat(chatId, context.signal)).id;
      await api.drain(context.signal);
      const response = await this.openPage(
        {
          actor: request.actor,
          view: request.view,
          type: "rendered",
          template: "telegram",
          ...(request.isolation && { isolation: request.isolation }),
          viewport: request.viewport,
        },
        {
          ...context,
          emit: (event) => {
            if (event.kind === "view_closed" && event.view === request.view)
              this.forget(request.view);
            return context.emit(event);
          },
        }
      );
      opened = true;
      this.conversations.set(request.view, {
        actor: request.actor,
        api,
        token,
        chatId,
        me,
        messages: new Map(),
        mine: new Set(),
        changed: new Map(),
      });
      await this.paint(request.view, context);
      return response;
    } catch (error) {
      this.conversations.delete(request.view);
      if (opened) {
        try {
          await this.options.closeView(
            { view: request.view },
            { ...context, signal: AbortSignal.timeout(10000) }
          );
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            "Telegram view initialization and cleanup failed",
            { cause: cleanupError }
          );
        }
      }
      if (error instanceof TelegramApiError)
        throw new StageError(502, "env", error.message, { cause: error });
      throw error;
    } finally {
      this.opening.delete(request.view);
    }
  }
  private async sleep(ms: number, signal: AbortSignal) {
    if (this.options.sleep) await this.options.sleep(ms, signal);
    else await delay(ms, undefined, { signal });
  }
  private now() {
    return (this.options.now ?? Date.now)();
  }
  private conversation(view: string, actor: string) {
    const value = this.conversations.get(view);
    if (!value || value.actor !== actor)
      throw new StageError(403, "view_forbidden", "Telegram view is not available to this actor");
    return value;
  }
  private safe(value: string) {
    for (const token of this.tokens) value = value.replaceAll(token, "***");
    return value;
  }
  private async paint(view: string, context: DriverContext) {
    const value = this.conversations.get(view)!;
    await this.render(
      {
        view,
        content: {
          template: "telegram",
          title: "Telegram conversation",
          messages: [...value.messages.values()].slice(-200).map((message) => ({
            id: String(message.message_id),
            author: this.safe(message.from?.username ?? message.from?.first_name ?? "Unknown"),
            time:
              Number.isFinite(message.date) && Math.abs(message.date) <= 8640000000000
                ? new Date(message.date * 1000).toISOString().slice(11, 19)
                : "Unknown",
            html: (this.safe(messagePlain(message)) !== messagePlain(message)
              ? `<p>${esc(this.safe(messagePlain(message)))}</p>`
              : this.safe(messageHtml(message))
            ).slice(0, 64000),
            buttons: (message.reply_markup?.inline_keyboard ?? [])
              .flat()
              .slice(0, 25)
              .map((button) => ({ label: this.safe(button.text).slice(0, 16000) })),
          })),
        },
      },
      context
    );
  }
  private driver(context: ToolContext): DriverContext {
    return {
      signal: context.signal ?? AbortSignal.timeout(120_000),
      emit: (event) => {
        if (!context.emit) throw new Error("Missing event sink");
        return context.emit(event);
      },
    };
  }
  private async refresh(view: string, actor: string, context: DriverContext) {
    const value = this.conversation(view, actor);
    for (let attempt = 0; ; attempt++) {
      context.signal.throwIfAborted();
      if (!value.refreshing) {
        const work = (async () => {
          let changed = false;
          for (const update of await value.api.updates(context.signal)) {
            const message = update.message ?? update.edited_message;
            if (!message || String(message.chat.id) !== String(value.chatId)) continue;
            this.remember(value, message);
            changed = true;
          }
          if (changed) await this.paint(view, context);
        })();
        value.refreshing = { work, signal: context.signal };
        // Clear before the next poll, including failures, without an unhandled rejection.
        void work
          .finally(() => {
            if (value.refreshing?.work === work) value.refreshing = undefined;
          })
          .catch(() => {});
      }
      const poll = value.refreshing;
      try {
        await poll.work;
        context.signal.throwIfAborted();
        return;
      } catch (error) {
        context.signal.throwIfAborted();
        if (attempt > 0 || poll.signal === context.signal || !poll.signal.aborted) throw error;
      }
    }
  }

  private remember(value: Conversation, message: TelegramMessage) {
    value.messages.set(message.message_id, message);
    value.changed.set(message.message_id, this.now());
    if (value.messages.size > 200) {
      const first = value.messages.keys().next().value!;
      value.messages.delete(first);
      value.changed.delete(first);
      value.mine.delete(first);
    }
  }
  private matching(value: Conversation, filter: z.infer<typeof filterSchema>) {
    return [...value.messages.values()].filter((message) => {
      const mine = value.mine.has(message.message_id);
      const author = message.from?.username;
      return (
        (filter.from === undefined ||
          (filter.from === "actor"
            ? mine
            : filter.from === "bot"
              ? !mine && message.from?.is_bot !== false
              : author?.replace(/^@/, "") === filter.from.replace(/^@/, ""))) &&
        (filter.contains === undefined || messagePlain(message).includes(filter.contains)) &&
        (filter.reply_to === undefined ||
          (message.reply_to_message !== undefined &&
            value.mine.has(message.reply_to_message.message_id)))
      );
    });
  }
  private summary(
    value: Conversation,
    filter: z.infer<typeof filterSchema> = {},
    currentTurn = false
  ): JsonObject {
    return {
      messages: this.matching(value, filter)
        .filter((message) => !currentTurn || message.message_id >= (value.sentAfter ?? -Infinity))
        .map((message) => ({
          id: message.message_id,
          from: this.safe(message.from?.username ?? "Unknown"),
          text: this.safe(messagePlain(message)).slice(0, 16000),
          buttons: (message.reply_markup?.inline_keyboard ?? []).flat().map((button) => ({
            text: this.safe(button.text),
            kind: button.url ? "url" : "callback",
          })),
        }))
        .slice(-20),
    };
  }
  private tools(): ToolCommand[] {
    const tool = <T extends JsonObject>(
      name: string,
      description: string,
      inputSchema: z.ZodType<T>,
      execute: ToolCommand<T>["execute"]
    ): ToolCommand => ({
      name,
      description,
      scope: "view",
      allowRendered: true,
      ...(name === "telegram_open_button" && { viewArgs: ["page"] }),
      inputSchema,
      execute: async (input, context) => {
        try {
          return await execute(input as T, context);
        } catch (error) {
          if (
            error instanceof TelegramApiError ||
            (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
          )
            return {
              data: {},
              error: {
                code: "env",
                message: (error instanceof TelegramApiError
                  ? error
                  : new TelegramApiError("timeout")
                ).message,
              },
            };
          throw error;
        }
      },
    });
    return [
      tool(
        "telegram_read",
        "Read recent Telegram messages and edits",
        z.object(base).strict(),
        async (input, context) => {
          await this.refresh(input.view, context.actor, this.driver(context));
          return { data: this.summary(this.conversation(input.view, context.actor)) };
        }
      ),
      tool(
        "telegram_send",
        "Send a message, mention or command; optionally reply to a message ID",
        z
          .object({
            ...base,
            text: z.string().min(1).max(4096),
            reply_to: z.number().int().positive().optional(),
          })
          .strict(),
        async (input, context) => {
          const value = this.conversation(input.view, context.actor);
          const driver = this.driver(context);
          const key = String(value.chatId);
          const work = (this.sendQueues.get(key) ?? Promise.resolve())
            .catch(() => {})
            .then(async () => {
              driver.signal.throwIfAborted();
              let times = (this.sends.get(String(value.chatId)) ?? []).filter(
                (t) => t > this.now() - 60000
              );
              // Reserve two sends for the host-only baseline restoration hook.
              if (times.length >= 18)
                await this.sleep(Math.max(1, times[0]! + 60000 - this.now()), driver.signal);
              times = times.filter((t) => t > this.now() - 60000);
              times.push(this.now());
              this.sends.set(String(value.chatId), times);
              const api = new TelegramApi(value.token, {
                ...this.options,
                retry: (method, seconds) =>
                  driver.emit({
                    kind: "console",
                    by: "system",
                    actor: context.actor,
                    view: input.view,
                    level: "warning",
                    text: `env: Telegram ${method} rate limited; retry_after=${seconds}s`,
                  }),
              });
              return api.send(value.chatId, input.text, input.reply_to, driver.signal);
            });
          this.sendQueues.set(key, work);
          let sent: TelegramMessage;
          try {
            sent = await work;
          } finally {
            if (this.sendQueues.get(key) === work) this.sendQueues.delete(key);
          }
          value.sentAfter = sent.message_id;
          this.remember(value, sent);
          value.mine.add(sent.message_id);
          await this.paint(input.view, driver);
          return { data: { id: sent.message_id } };
        }
      ),
      tool(
        "telegram_wait_for",
        "Wait inside the stage for matching messages and stream quiet (default 30 seconds)",
        z
          .object({
            ...base,
            ...filterSchema.shape,
            within: z.number().int().min(1).max(600000).default(120000),
            quiet: z.number().int().min(0).max(120000).default(30000),
          })
          .strict(),
        async (input, context) => {
          const driver = this.driver({
              ...context,
              signal: AbortSignal.any([
                context.signal ?? new AbortController().signal,
                AbortSignal.timeout(input.within),
              ]),
            }),
            value = this.conversation(input.view, context.actor),
            end = this.now() + input.within;
          do {
            await this.refresh(input.view, context.actor, driver);
            const filter = { ...input, from: input.from ?? "bot" };
            const matches = this.matching(value, filter).filter(
              (message) => message.message_id >= (value.sentAfter ?? -Infinity)
            );
            if (
              matches.length >= (input.count ?? 1) &&
              matches.every(
                (message) =>
                  this.now() - (value.changed.get(message.message_id) ?? this.now()) >= input.quiet
              )
            )
              return { data: this.summary(value, filter, true) };
            await this.sleep(Math.min(250, Math.max(1, end - this.now())), driver.signal);
          } while (this.now() < end);
          return {
            data: { class: "env" },
            error: {
              code: "env",
              message: "env: Telegram wait timed out before matching messages became quiet",
            },
          };
        }
      ),
      tool(
        "telegram_open_button",
        "Open a URL button in an existing page view owned by this actor",
        z
          .object({
            ...base,
            text: z.string().min(1),
            page: z.string().min(1),
            message_id: z.number().int().positive().optional(),
          })
          .strict(),
        async (input, context): Promise<ToolOutput> => {
          const value = this.conversation(input.view, context.actor),
            driver = this.driver(context);
          await this.refresh(input.view, context.actor, driver);
          const target = this.pages
            .list()
            .find(
              (view) =>
                view.view === input.page && view.actor === context.actor && view.type === "page"
            );
          if (!target)
            return {
              data: {},
              error: { code: "forbidden", message: "An owned page view is required" },
            };
          const button = [...value.messages.values()]
            .reverse()
            .filter(
              (message) => input.message_id === undefined || message.message_id === input.message_id
            )
            .flatMap((message) => (message.reply_markup?.inline_keyboard ?? []).flat())
            .find((button) => button.text === input.text);
          if (!button)
            return {
              data: {},
              error: { code: "not_found", message: "Telegram button was not found" },
            };
          const url = button.url && URL.canParse(button.url) ? new URL(button.url) : undefined;
          if (
            !url ||
            ["t.me", "telegram.me"].includes(url.hostname.toLowerCase().replace(/^www\./, ""))
          )
            return {
              data: {},
              error: {
                code: "bot_unsupported",
                message:
                  "bot_unsupported: Callback buttons and Telegram deep links require a human",
              },
            };
          if (this.safe(url.href) !== url.href || !["http:", "https:"].includes(url.protocol))
            return {
              data: {},
              error: {
                code: "bot_unsupported",
                message: "bot_unsupported: Unsupported button URL",
              },
            };
          try {
            await this.options.navigate(input.page, url.href, context);
          } catch (error) {
            if (error instanceof StageError && error.code === "url_forbidden")
              return {
                data: {},
                error: { code: "forbidden", message: "Button URL is outside the target allowlist" },
              };
            throw error;
          }
          return { data: { url: this.safe(url.href), page: input.page } };
        }
      ),
    ];
  }
  readonly expect: StageDrivers["expect"] = async (
    request,
    context
  ): Promise<Awaited<ReturnType<StageDrivers["expect"]>>> => {
    if (!request.view)
      return { passed: false, reason: "Telegram requires a view", evidence: { invalid: true } };
    const value = this.conversation(request.view, request.actor);
    const parsed = filterSchema.safeParse(request.condition);
    if (
      !parsed.success ||
      !["telegram.message", "telegram.no_message"].includes(request.condition.type)
    )
      return { passed: false, reason: "Invalid Telegram condition", evidence: { invalid: true } };
    const negative = request.condition.type === "telegram.no_message";
    const duration =
      typeof request.condition.for === "string"
        ? /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(request.condition.for)
        : undefined;
    if (
      negative &&
      (!duration ||
        Number(duration[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[duration[2]!] ?? 0) >
          600000)
    )
      return {
        passed: false,
        reason: "telegram.no_message requires for",
        evidence: { invalid: true },
      };
    const end =
      this.now() +
      (duration
        ? Number(duration[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[duration[2]!] ?? 0)
        : 0);
    const baseline = new Map(value.messages);
    for (;;) {
      await this.refresh(request.view, request.actor, context);
      const count = this.matching(value, parsed.data).filter((message) =>
        negative
          ? baseline.get(message.message_id) !== message
          : message.message_id >= (value.sentAfter ?? -Infinity)
      ).length;
      if (count >= (parsed.data.count ?? 1))
        return { passed: !negative, evidence: { count, ...(negative && { terminal: true }) } };
      if (!negative || this.now() >= end) return { passed: negative, evidence: { count } };
      await this.sleep(Math.min(250, end - this.now()), context.signal);
    }
  };
}
