import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  discordToolNames,
  idSchema,
  jsonObjectSchema,
  renderedContentSchema,
} from "@corvo/qa-engine/protocol";
import {
  DiscordApi,
  DiscordObserverError,
  retryableDiscordError,
  discordId,
  type DiscordMessage,
} from "./discord-api";
import { StageError } from "./drivers";
import { assertPageUrl } from "./page-policy";
import type { PageView, PageViews } from "./page-views";
import type { SurfaceAdapter, ToolCommand, ToolContext } from "./surface-adapter";
import { invalidExpectation } from "./web-expect";

const text = z.string().min(1).max(4000);
const filters = {
  contains: text.optional(),
  embed_title: text.optional(),
  has_button: text.optional(),
  from: text.optional(),
  reply_to: discordId.optional(),
  count: z.number().int().positive().max(100).optional(),
};
const schemas = {
  discord_read: z.strictObject({ view: idSchema }),
  discord_wait_for: z.strictObject({
    view: idSchema,
    ...filters,
    within: z
      .string()
      .regex(/^\d+(?:\.\d+)?(?:ms|s|m)$/)
      .default("10s"),
  }),
  discord_open_button: z.strictObject({
    view: idSchema,
    sourceView: idSchema,
    message: discordId,
    label: text,
  }),
} satisfies Record<(typeof discordToolNames)[number], z.ZodType>;
const conditionSchema = z.strictObject({
  type: z.literal("discord.message"),
  view: idSchema.optional(),
  channel: discordId.optional(),
  within: text.optional(),
  ...filters,
});
function matches(
  item: DiscordMessage,
  condition: z.infer<typeof conditionSchema> | z.infer<typeof schemas.discord_wait_for>
) {
  return (
    (!condition.contains ||
      [
        item.content,
        ...item.embeds.flatMap((embed) => [
          embed.title,
          embed.description,
          ...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
          embed.footer,
        ]),
      ]
        .filter(Boolean)
        .join("\n")
        .includes(condition.contains)) &&
    (!condition.embed_title ||
      item.embeds.some((embed) => embed.title?.includes(condition.embed_title!))) &&
    (!condition.has_button ||
      item.buttons.some((button) => button.label === condition.has_button)) &&
    (!condition.from || item.author === condition.from || item.authorId === condition.from) &&
    (!condition.reply_to || item.replyTo === condition.reply_to)
  );
}
export function discordSurface(
  pages: PageViews,
  api: DiscordApi,
  secrets: readonly string[]
): SurfaceAdapter {
  const cache = new WeakMap<
    PageView,
    { at: number; messages: DiscordMessage[]; serialized: string }
  >();
  function channel(view: string, actor: string) {
    const entry = pages.entry(view, actor);
    if (!entry.source || entry.template !== "chat")
      throw new StageError(400, "discord_view_required", "A Discord chat view is required");
    return entry.source.channel;
  }
  async function refresh(view: string, context: ToolContext, readSignal = context.signal) {
    const entry = pages.entry(view, context.actor);
    channel(view, context.actor);
    const previous = cache.get(entry);
    if (previous && Date.now() - previous.at < 1000) return previous.messages;
    const messages = await api.read(channel(view, context.actor), readSignal);
    // Redact strings before pushing DOM so known credentials cannot enter recordings.
    const safe = JSON.parse(JSON.stringify(messages), (_key, value: unknown) => {
      if (typeof value !== "string") return value;
      for (const secret of secrets) if (secret) value = (value as string).split(secret).join("***");
      return value;
    }) as DiscordMessage[];
    const serialized = JSON.stringify(safe);
    if (serialized !== previous?.serialized) {
      const content = renderedContentSchema.parse({
        template: "chat",
        title: `Discord · ${channel(view, context.actor)}`,
        messages: safe.map((item) => ({
          id: item.id,
          author: item.author,
          time: item.time,
          content: item.content,
          embeds: item.embeds,
          buttons: item.buttons.map(({ label, url }) => ({ label, ...(url ? { url } : {}) })),
        })),
      });
      await pages.render(
        { view, content },
        {
          signal: context.signal ?? AbortSignal.timeout(15000),
          emit: pages.entry(view, context.actor).emit,
        }
      );
    }
    cache.set(entry, { at: Date.now(), messages: safe, serialized });
    return safe;
  }
  const tools: ToolCommand[] = Object.entries(schemas).map(([name, inputSchema]) => ({
    name,
    inputSchema,
    scope: "view",
    allowRendered: name !== "discord_open_button",
    description:
      name === "discord_read"
        ? "Refresh the bound Discord channel's latest 100 messages and rendered cards."
        : name === "discord_wait_for"
          ? "Poll the bound Discord channel for matching message/card fields (within at most 60s)."
          : "Open one cached URL button by exact label and message ID from sourceView into an owned web page view. Interaction buttons are unsupported.",
    execute: async (input, context) => {
      try {
        if (name === "discord_open_button") {
          const args = schemas.discord_open_button.parse(input);
          channel(args.sourceView, context.actor);
          const target = pages.entry(args.view, context.actor);
          if (target.info.type !== "page") throw new Error("A web page target is required");
          const buttons =
            cache
              .get(pages.entry(args.sourceView, context.actor))
              ?.messages.find((message) => message.id === args.message)
              ?.buttons.filter((button) => button.label === args.label) ?? [];
          if (buttons.length !== 1 || !buttons[0]?.link || !buttons[0].url)
            throw new DiscordObserverError("discord_not_found");
          const url = buttons[0].url;
          assertPageUrl(url, pages.config);
          await pages.run(args.view, context, async (page, operation) => {
            await page.goto(url, { waitUntil: "domcontentloaded", signal: operation.signal });
          });
          return {
            data: {
              view: args.view,
              sourceView: args.sourceView,
              message: args.message,
              label: args.label,
              url,
            },
          };
        }
        if (name === "discord_read") {
          const args = schemas.discord_read.parse(input);
          return { data: jsonObjectSchema.parse({ messages: await refresh(args.view, context) }) };
        }
        const args = schemas.discord_wait_for.parse(input);
        const match = /^(\d+(?:\.\d+)?)(ms|s|m)$/.exec(args.within)!;
        const ms = Number(match[1]) * ({ ms: 1, s: 1000, m: 60000 }[match[2]!] ?? 0);
        if (ms <= 0 || ms > 60000)
          return {
            data: {},
            error: { code: "invalid_input", message: "Discord wait must be between 1ms and 60s" },
          };
        const deadline = AbortSignal.timeout(Math.ceil(ms));
        const signal = AbortSignal.any([deadline, ...(context.signal ? [context.signal] : [])]);
        let lastError: DiscordObserverError | undefined;
        try {
          do {
            signal.throwIfAborted();
            try {
              const messages = await refresh(args.view, context, signal);
              lastError = undefined;
              const found = messages.filter((item) => matches(item, args));
              if (found.length >= (args.count ?? 1))
                return { data: jsonObjectSchema.parse({ messages: found }) };
            } catch (error) {
              if (!retryableDiscordError(error)) throw error;
              lastError = error;
            }
            await delay(1000, undefined, { signal });
          } while (!signal.aborted);
        } catch (error) {
          context.signal?.throwIfAborted();
          if (!deadline.aborted) throw error;
        }
        if (lastError) throw lastError;
        throw new DiscordObserverError(
          "discord_timeout",
          "Discord message was not found within the deadline"
        );
      } catch (error) {
        if (error instanceof DiscordObserverError)
          return { data: {}, error: { code: error.code, message: error.message } };
        throw error;
      }
    },
  }));
  return {
    name: "discord",
    views: pages.filteredViews(true),
    tools,
    retryableExpectError: (error) =>
      error instanceof StageError &&
      ["discord_rate_limited", "discord_unavailable", "discord_timeout"].includes(error.code),
    expect: async (request, context) => {
      const parsed = conditionSchema.safeParse(request.condition);
      if (
        !request.view ||
        !parsed.success ||
        (parsed.data.view && parsed.data.view !== request.view)
      )
        return invalidExpectation();
      const bound = channel(request.view, request.actor);
      if (parsed.data.channel && parsed.data.channel !== bound)
        return invalidExpectation("Condition channel must match the bound Discord view");
      let messages: DiscordMessage[];
      try {
        messages = await refresh(
          request.view,
          {
            actor: request.actor,
            signal: context.signal,
          },
          context.expectDeadline
            ? AbortSignal.any([context.signal, context.expectDeadline])
            : context.signal
        );
      } catch (error) {
        context.signal.throwIfAborted();
        if (context.expectDeadline?.aborted)
          throw new StageError(502, "discord_timeout", "Discord observer request timed out");
        if (error instanceof DiscordObserverError)
          throw new StageError(502, error.code, error.message);
        throw error;
      }
      const found = messages.filter((item) => matches(item, parsed.data));
      return {
        passed: found.length >= (parsed.data.count ?? 1),
        evidence: { ids: found.map((item) => item.id), count: found.length },
      };
    },
  };
}
