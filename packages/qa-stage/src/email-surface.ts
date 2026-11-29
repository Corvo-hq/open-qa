import { z } from "zod";
import { EmailInboxError, type GmailInbox } from "./vendor/gmail";
import { emailToolNames, idSchema, jsonObjectSchema } from "@corvo/qa-engine/protocol";
import { projectEmail } from "./email-message";
import { StageError } from "./drivers";
import { assertPageUrl } from "./page-policy";
import type { PageView, PageViews } from "./page-views";
import type { SurfaceAdapter, ToolContext } from "./surface-adapter";
import { invalidExpectation } from "./web-expect";

const text = z.string().min(1).max(1000);
const schemas = {
  email_read: z.strictObject({ view: idSchema }),
  email_open_link: z.strictObject({ view: idSchema, sourceView: idSchema, message: text, text }),
};
const condition = z.strictObject({
  type: z.literal("email.received"),
  view: idSchema.optional(),
  to: z.email(),
  subject: text.optional(),
  subject_contains: text.optional(),
  contains: text.optional(),
  within: text.optional(),
});
type Projection = ReturnType<typeof projectEmail>;
export function emailSurface(
  pages: PageViews,
  inbox: GmailInbox,
  known: readonly string[],
  remember: (values: string[]) => void,
  afterMs = Math.max(0, Date.now() - 60000)
): SurfaceAdapter {
  const cache = new WeakMap<PageView, { at: number; messages: Projection[] }>();
  function bound(view: string, actor: string) {
    const entry = pages.entry(view, actor);
    if (entry.template !== "email" || !entry.email)
      throw new StageError(400, "email_view_required", "An actor-bound email view is required");
    return entry;
  }
  async function refresh(view: string, context: ToolContext) {
    const entry = bound(view, context.actor);
    const previous = cache.get(entry);
    if (previous && Date.now() - previous.at < 1000) return previous.messages;
    try {
      const raw = await inbox.read({ to: entry.email!.address, afterMs }, context.signal);
      const messages = raw.slice(0, 5).map((message) => projectEmail(message, known));
      remember(messages.flatMap((message) => message.secrets));
      // Discover secrets across the entire batch before projecting any of its messages.
      const safe = raw.slice(0, 5).map((message) => projectEmail(message, known));
      const latest = safe[0];
      if (latest)
        await pages.render(
          {
            view,
            content: {
              template: "email",
              from: latest.safe.from || "Unknown sender",
              subject: latest.safe.subject || "(No subject)",
              html: latest.html,
            },
          },
          { signal: context.signal ?? AbortSignal.timeout(15000), emit: entry.emit }
        );
      cache.set(entry, { at: Date.now(), messages: safe });
      return safe;
    } catch (error) {
      context.signal?.throwIfAborted();
      if (error instanceof EmailInboxError)
        throw new StageError(502, `email_${error.reason}`, error.message);
      throw error;
    }
  }
  return {
    name: "email",
    views: {
      list: () => pages.list().filter((view) => !!pages.entry(view.view).email),
      observe: pages.observe.bind(pages),
      snapshot: pages.snapshot.bind(pages),
      screenshot: pages.screenshot.bind(pages),
      text: pages.text.bind(pages),
    },
    tools: emailToolNames.map((name) => ({
      name,
      inputSchema: schemas[name],
      scope: "view",
      allowRendered: name === "email_read",
      ...(name === "email_open_link" ? { viewArgs: ["sourceView"] } : {}),
      description:
        name === "email_read"
          ? "Read the actor's leased inbox and render its newest message. Codes and link tokens are masked."
          : "Open a cached email link by its exact visible text and message ID from sourceView into an owned web page view. No URL argument is accepted.",
      execute: async (input, context) => {
        if (name === "email_read") {
          const args = schemas.email_read.parse(input);
          return {
            data: jsonObjectSchema.parse({
              messages: (await refresh(args.view, context)).map((message) => message.safe),
            }),
          };
        }
        const args = schemas.email_open_link.parse(input);
        const source = bound(args.sourceView, context.actor);
        const target = pages.entry(args.view, context.actor);
        if (target.info.type !== "page")
          throw new StageError(400, "email_target", "A web page target is required");
        const message = cache
          .get(source)
          ?.messages.find((message) => message.safe.id === args.message);
        const candidates =
          message?.safe.links.flatMap((link, index) =>
            link.text === args.text ? [message.links[index]!] : []
          ) ?? [];
        if (candidates.length !== 1)
          throw new StageError(400, "email_link", "Email link must match exactly one cached link");
        const url = candidates[0]!.url;
        assertPageUrl(url, pages.config);
        await pages.run(args.view, context, async (page, operation) => {
          await page.goto(url, { waitUntil: "domcontentloaded", signal: operation.signal });
        });
        return { data: { opened: true, message: args.message, text: args.text } };
      },
    })),
    expectPollIntervalMs: 1000,
    retryableExpectError: (error) =>
      error instanceof StageError && ["email_rate", "email_unavailable"].includes(error.code),
    expect: async (request, context) => {
      const parsed = condition.safeParse(request.condition);
      if (
        !request.view ||
        !parsed.success ||
        (parsed.data.view && parsed.data.view !== request.view)
      )
        return invalidExpectation();
      const entry = bound(request.view, request.actor);
      if (parsed.data.to.toLowerCase() !== entry.email!.address.toLowerCase())
        return invalidExpectation("Condition recipient must match the actor's leased inbox");
      let messages: Projection[];
      try {
        messages = await refresh(request.view, {
          actor: request.actor,
          signal: context.expectDeadline
            ? AbortSignal.any([context.signal, context.expectDeadline])
            : context.signal,
        });
      } catch (error) {
        context.signal.throwIfAborted();
        if (context.expectDeadline?.aborted)
          throw new StageError(502, "email_unavailable", "Email request timed out");
        throw error;
      }
      const filter = parsed.data;
      const found = messages.filter(
        ({ safe }) =>
          (!filter.subject || safe.subject.includes(filter.subject)) &&
          (!filter.subject_contains || safe.subject.includes(filter.subject_contains)) &&
          (!filter.contains || safe.text.includes(filter.contains))
      );
      return {
        passed: found.length > 0,
        evidence: { ids: found.map((message) => message.safe.id), count: found.length },
      };
    },
  };
}
