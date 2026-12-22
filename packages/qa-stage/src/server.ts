import { maskedScreenshot } from "./screenshot-mask";
import { registerWatch } from "./watch";
import { GmailInbox } from "./vendor/gmail";
import { emailSurface } from "./email-surface";
import { mkdir } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { loadProviderRegistry, type Clock, type ProviderRegistry } from "@corvo/qa-engine";
import {
  createProviderAdapters,
  type ProviderSurfaceAdapter,
  type StageProvider,
} from "./providers";
import { controlSchemas, type HealthResponse } from "@corvo/qa-engine/protocol";
import { createAuthenticator, type Principal } from "./auth";
import type { StageConfig } from "./config";
import { StageError, type DriverContext, type StageDrivers } from "./drivers";
import { EventLog, type EventInput } from "./event-log";
import { handleMcpRequest, type RegisterTools } from "./mcp";
import { createStageClock } from "./stage-clock";
import { ToolGateway, type ToolGatewayOptions } from "./tool-gateway";
import { PageViews } from "./page-views";
import { ExpectEngine } from "./expect-engine";
import { redactExpectEvidence } from "./expect-evidence";
import type { TelegramApiOptions } from "./telegram-api";
import { TelegramSurface } from "./telegram-surface";
import { assertPageUrl } from "./page-policy";
import { DiscordApi } from "./discord-api";
import { discordSurface } from "./discord-surface";
import { httpSurface } from "./system-http";
import { dbSurface, libsqlQuery } from "./system-db";
import { logsSurface } from "./system-logs";
import { githubSurface } from "./system-github";
import { PageRecording } from "./page-recording";

import { RENDERED_CSP, RENDERED_PATH, renderedShell } from "./rendered";

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const STREAM_BATCH_EVENTS = 100;
const STREAM_BATCH_CHARS = 256 * 1024;
export const MAX_EVENT_STREAMS = 16;

export interface StageExtensions {
  providers?: ProviderRegistry<StageProvider>;
  telegram?: TelegramApiOptions;
  discordFetch?: typeof fetch;
  emailFetch?: typeof fetch;
  gateway?: ToolGatewayOptions;
  drivers?: Partial<StageDrivers>;
  registerTools?: RegisterTools;
  clock?: Clock;
  /** Values to mask, never exposed through agent secret references. */
  redactions?: readonly string[];
  watch?: {
    token: string;
    frames: (signal: AbortSignal) => Promise<{ view: string; png: string; masked?: boolean }[]>;
  };
  onRedactions?: (values: readonly string[]) => void;
}
export interface StageAppOptions extends StageExtensions {
  tokens: Pick<StageConfig, "conductorToken" | "actorTokens">;
  log: EventLog;
  clock: Clock;
}
export interface StageApp {
  app: Hono<{ Variables: { principal: Principal } }>;
  addRedactions(values: readonly string[]): void;
  // Marks the stage as stopping and ends every open event stream.
  close(): void;
}

function fail(c: Context, status: ContentfulStatusCode, code: string, message: string) {
  return c.json({ error: { code, message } }, status);
}

export function createStageApp(options: StageAppOptions): StageApp {
  const { log, clock, drivers = {} } = options;
  const authenticate = createAuthenticator(options.tokens);
  const streams = new Set<() => void>();
  const secrets = [
    options.watch?.token ?? "",
    options.tokens.conductorToken,
    ...Object.values(options.tokens.actorTokens),
    ...Object.values(options.gateway?.secrets ?? {}),
    ...(options.redactions ?? []),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const gateway = new ToolGateway({
    ...options.gateway,
    clock,
    tokens: secrets,
    redactor: log.redactor,
  });
  log.redactor.add(secrets);
  const addRedactions = (values: readonly string[]) => {
    log.redactor.add(values);
    options.onRedactions?.(values);
  };
  let status: HealthResponse["status"] = "ready";
  const appendEvent = (event: EventInput) => {
    try {
      return log.append(event);
    } catch {
      status = "stopping";
      throw new Error("Event recording failed");
    }
  };
  const app = new Hono<{ Variables: { principal: Principal } }>();

  app.onError((err, c) => {
    if (err instanceof StageError) return fail(c, err.status, err.code, err.message);
    if (err instanceof HTTPException) return err.getResponse();
    console.error("Stage request failed:", log.redactor.text(String(err.stack ?? err)));
    return fail(c, 500, "internal", "Internal stage error");
  });

  app.get("/health", (c) =>
    c.json(controlSchemas.health.response.parse({ status, t: clock.now() }))
  );

  // Browsers receive only the static shell; pushed content never lives on an HTTP route.
  app.get(RENDERED_PATH, (c) => {
    c.header("content-security-policy", RENDERED_CSP);
    c.header("cache-control", "no-store");
    return c.html(renderedShell);
  });

  registerWatch(app, options.watch?.token, options.watch?.frames ?? (async () => []));

  app.use(async (c, next) => {
    const principal = authenticate(c.req.header("authorization"));
    if (!principal) return fail(c, 401, "unauthorized", "Missing or unknown bearer token");
    c.set("principal", principal);
    await next();
  });
  app.use(bodyLimit({ maxSize: MAX_BODY_BYTES }));

  const mcp = app.basePath("/mcp");
  mcp.use(async (c, next) => {
    if (c.get("principal").role !== "actor") {
      return fail(c, 403, "forbidden", "MCP requires an actor token");
    }
    if (status !== "ready") return fail(c, 503, "stage_stopping", "Stage is stopping");
    await next();
  });
  mcp.post("/", (c) => {
    const principal = c.get("principal") as Extract<Principal, { role: "actor" }>;
    return handleMcpRequest(
      c.req.raw,
      principal.actor,
      { append: appendEvent },
      options.registerTools ?? gateway.registerTools
    );
  });
  // Stateless transport: no standalone stream to GET and no session to DELETE.
  mcp.on(["GET", "DELETE"], "/", (c) => {
    c.header("allow", "POST");
    return fail(c, 405, "method_not_allowed", "Only POST is supported on /mcp");
  });

  const control = new Hono<{ Variables: { principal: Principal } }>();
  control.use(async (c, next) => {
    if (c.get("principal").role !== "conductor") {
      return fail(c, 403, "forbidden", "The control API requires the conductor token");
    }
    await next();
  });

  function route<Request, Response>(
    path: string,
    name: string,
    schemas: { request: z.ZodType<Request>; response: z.ZodType<Response> },
    driver: ((request: Request, context: DriverContext) => Promise<Response>) | undefined
  ): void {
    control.post(path, async (c) => {
      if (
        status !== "ready" &&
        [
          "openView",
          "renderView",
          "expect",
          "recordStart",
          "setStep",
          "replay",
          "executeTools",
          "captureEvidence",
          "fire",
        ].includes(name)
      )
        return fail(c, 503, "stage_stopping", "Stage is stopping");
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return fail(c, 400, "invalid_json", "Request body must be JSON");
      }
      const request = schemas.request.safeParse(body);
      if (!request.success) {
        return fail(c, 400, "invalid_request", z.prettifyError(request.error));
      }
      if (name === "openView") {
        const parsed = controlSchemas.openView.request.parse(request.data);
        if (parsed.type === "rendered" && parsed.telegram) addRedactions([parsed.telegram.token]);
      }
      if (!driver) return fail(c, 501, "not_implemented", `${name} is not implemented yet`);
      const response = await driver(request.data, {
        emit: appendEvent,
        signal: c.req.raw.signal,
      });
      return c.json(schemas.response.parse(response));
    });
  }
  route("/evidence", "captureEvidence", controlSchemas.captureEvidence, (request, context) =>
    gateway.captureEvidence(request, context)
  );
  route("/redactions", "addRedactions", controlSchemas.addRedactions, async ({ values }) => {
    addRedactions(values);
    return { ok: true };
  });
  route(
    "/tools/execute",
    "executeTools",
    controlSchemas.executeTools,
    async ({ calls }, context) => {
      if (calls.some(({ actor }) => !Object.hasOwn(options.tokens.actorTokens, actor)))
        throw new StageError(400, "invalid_actor", "Unknown tool actor");
      // Arm all calls before releasing them together through the normal permission and audit pipeline.
      const results = await Promise.all(
        calls.map(({ actor, tool, args }) =>
          gateway.call(
            {
              actor,
              signal: context.signal,
              emit: (event) => context.emit({ ...event, actor, by: "program" } as EventInput),
            },
            tool,
            args
          )
        )
      );
      return { results: results.map(({ image: _image, ...result }) => result) };
    }
  );
  route("/replay", "replay", controlSchemas.replay, (request, context) => {
    if (!Object.hasOwn(options.tokens.actorTokens, request.actor))
      throw new StageError(403, "actor_forbidden", "Unknown actor");
    if (!drivers.expect) throw new StageError(501, "not_implemented", "Expect is not implemented");
    return gateway.replay(request, context, drivers.expect);
  });
  route("/fire", "fire", controlSchemas.fire, (request, context) => gateway.fire(request, context));
  route("/actor/step", "setStep", controlSchemas.setStep, async (request, context) => {
    if (!Object.hasOwn(options.tokens.actorTokens, request.actor))
      throw new StageError(403, "actor_forbidden", "Unknown actor");
    context.signal.throwIfAborted();
    await drivers.setStep?.(request, context);
    context.signal.throwIfAborted();
    return gateway.setStep(request);
  });
  route("/views/render", "renderView", controlSchemas.renderView, drivers.renderView);
  route("/views", "openView", controlSchemas.openView, drivers.openView);
  route("/views/close", "closeView", controlSchemas.closeView, drivers.closeView);
  route("/expect", "expect", controlSchemas.expect, drivers.expect);
  route("/record/start", "recordStart", controlSchemas.recordStart, drivers.recordStart);
  route("/record/stop", "recordStop", controlSchemas.recordStop, drivers.recordStop);
  route(
    "/artifacts/flush",
    "flushArtifacts",
    controlSchemas.flushArtifacts,
    drivers.flushArtifacts
  );

  control.get("/events", (c) => {
    // EventSource reconnects with the original URL plus Last-Event-ID, so the header wins.
    const raw = c.req.header("last-event-id") ?? c.req.query("afterSeq");
    const request = controlSchemas.events.request.safeParse(
      raw === undefined ? {} : { afterSeq: raw.trim() === "" ? Number.NaN : Number(raw) }
    );
    if (!request.success) {
      return fail(c, 400, "invalid_request", z.prettifyError(request.error));
    }
    if (streams.size >= MAX_EVENT_STREAMS) {
      return fail(
        c,
        503,
        "too_many_streams",
        `At most ${MAX_EVENT_STREAMS} event streams may be open`
      );
    }
    return streamEvents(c.req.raw.signal, request.data.afterSeq);
  });
  app.route("/", control);

  // Pull-based: the next batch is read from the log only when the client has
  // taken the last one, so a slow reader holds at most one batch in memory.
  function streamEvents(signal: AbortSignal, afterSeq: number): Response {
    const encoder = new TextEncoder();
    let cursor = afterSeq;
    let wake: (() => void) | undefined;
    let end = () => {};
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          const unsubscribe = log.subscribe(() => wake?.());
          const heartbeat = setInterval(() => {
            if ((controller.desiredSize ?? 0) > 0)
              controller.enqueue(encoder.encode(": heartbeat\n\n"));
          }, HEARTBEAT_MS);
          end = () => {
            if (!streams.delete(end)) return;
            unsubscribe();
            clearInterval(heartbeat);
            wake?.();
            try {
              controller.close();
            } catch {
              // Already canceled by the client.
            }
          };
          streams.add(end);
          signal.addEventListener("abort", () => end(), { once: true });
        },
        async pull(controller) {
          while (streams.has(end)) {
            const batch = log.after(cursor, STREAM_BATCH_EVENTS);
            if (batch.length > 0) {
              let text = "";
              for (const event of batch) {
                text += `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
                cursor = event.seq;
                if (text.length >= STREAM_BATCH_CHARS) break;
              }
              controller.enqueue(encoder.encode(text));
              return;
            }
            await new Promise<void>((resolve) => (wake = resolve));
            wake = undefined;
          }
        },
        cancel() {
          end();
        },
      },
      { highWaterMark: 1 }
    );
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      },
    });
  }

  return {
    app,
    addRedactions,
    close() {
      status = "stopping";
      for (const end of [...streams]) end();
    },
  };
}

export interface RunningStage {
  url: string;
  log: EventLog;
  close(): Promise<void>;
}

export async function startStageServer(
  config: StageConfig,
  extensions: StageExtensions = {}
): Promise<RunningStage> {
  const references = config.providers ?? [];
  const registry = extensions.providers ?? (await loadProviderRegistry<StageProvider>());
  const custom = createProviderAdapters(registry, references);
  const customViews = new Map<string, ProviderSurfaceAdapter>();
  if (
    (custom.surfaces.size || custom.tools.length) &&
    (!config.page || config.page.target === "prod")
  )
    throw new Error("Custom stage capabilities require a non-production page policy");
  for (const reference of references) {
    if (
      reference.kind === "access" &&
      !(reference.id === "cloudflare" ? config.page?.access : config.page?.accessHeaders)
    )
      throw new Error(`Unavailable stage access policy: ${reference.id}`);
    if (reference.provider !== "open-qa") continue;
    if (
      reference.kind === "surface" &&
      (!config.page ||
        reference.id === "testapp" ||
        reference.id === "desktop" ||
        (reference.id === "email" && !config.email) ||
        (reference.id === "discord" && !config.discord) ||
        (reference.id === "telegram" && config.page.target === "prod"))
    )
      throw new Error(`Unavailable stage surface: ${reference.id}`);
    if (
      reference.kind === "tool" &&
      (reference.id === "http"
        ? !config.page
        : !config.systems?.[reference.id as "db" | "logs" | "github"])
    )
      throw new Error(`Unavailable stage tool: ${reference.id}`);
  }
  await mkdir(config.dir, { recursive: true });
  const clock = extensions.clock ?? createStageClock();
  const log = new EventLog(join(config.dir, "events.ndjson"), clock);
  const systemSecrets = config.systems?.secrets ?? {};
  const redactions = [
    ...(config.watchToken ? [config.watchToken] : []),
    ...(config.redactions ?? []),
    ...(extensions.redactions ?? []),
    ...Object.values(systemSecrets),
    ...(config.systems?.db ? [config.systems.db.token] : []),
    ...(config.systems?.logs ? [config.systems.logs.accessToken] : []),
    ...(config.systems?.github ? [config.systems.github.token] : []),
    ...(config.discord ? [config.discord.botToken] : []),
    ...(config.email ? Object.values(config.email) : []),
    ...(config.page?.access ? [config.page.access.clientId, config.page.access.clientSecret] : []),
    ...Object.values(config.page?.accessHeaders?.headers ?? {}),
  ];
  const recording = config.page
    ? new PageRecording(
        config.dir,
        clock,
        [
          ...redactions,
          config.conductorToken,
          ...Object.values(config.actorTokens),
          ...Object.values(extensions.gateway?.secrets ?? {}),
        ],
        config.page.sensitiveSelectors
      )
    : undefined;
  const pages = config.page
    ? new PageViews(
        { ...config.page, headed: config.headed ?? config.page.headed },
        config.dir,
        Object.keys(config.actorTokens),
        undefined,
        recording
      )
    : undefined;
  const configuredSecrets = [
    ...redactions,
    config.conductorToken,
    ...Object.values(config.actorTokens),
    ...Object.values(extensions.gateway?.secrets ?? {}),
  ];
  pages?.addRedactions(configuredSecrets);
  pages?.addPixelSecrets(configuredSecrets);
  const telegram = pages
    ? new TelegramSurface(pages, pages.drivers.renderView, pages.drivers.openView, {
        ...extensions.telegram,
        closeView: pages.drivers.closeView,
        navigate: async (view, url, context) => {
          assertPageUrl(url, pages.config);
          await pages.run(view, context, async (page, bounded) => {
            await page.goto(url, { waitUntil: "domcontentloaded", signal: bounded.signal });
          });
        },
      })
    : undefined;
  const discord =
    pages && config.discord
      ? discordSurface(pages, new DiscordApi(config.discord.botToken, extensions.discordFetch), [
          ...redactions,
          config.conductorToken,
          ...Object.values(config.actorTokens),
          ...Object.values(extensions.gateway?.secrets ?? {}),
        ])
      : undefined;
  const email =
    pages && config.email
      ? emailSurface(
          pages,
          new GmailInbox(config.email, extensions.emailFetch),
          redactions,
          (values) => {
            const fresh = values.filter((value) => value && !redactions.includes(value));
            redactions.push(...fresh);
            pages.addRedactions(fresh);
            pages.addPixelSecrets(fresh);
            recording?.addRedactions(fresh);
            stage.addRedactions(fresh);
          }
        )
      : undefined;
  const web = pages && {
    ...pages.surface,
    views: {
      list: () =>
        pages.surface
          .views!.list()
          .filter((view) => !telegram!.owns(view.view) && !pages.entry(view.view).email),
      observe: pages.observe.bind(pages),
      snapshot: pages.snapshot.bind(pages),
      screenshot: pages.screenshot.bind(pages),
      text: pages.text.bind(pages),
    },
  };
  const surfaces = [
    ...(web ? [web] : []),
    ...(telegram ? [telegram.surface] : []),
    ...(discord ? [discord] : []),
    ...(email ? [email] : []),
    ...(config.page ? [httpSurface(config.page)] : []),
    ...(config.systems?.db
      ? [dbSurface(config.systems.target, libsqlQuery(config.systems.db))]
      : []),
    ...(config.systems?.logs ? [logsSurface(config.systems.logs)] : []),
    ...(config.systems?.github ? [githubSurface(config.systems.github)] : []),
    ...(extensions.gateway?.surfaces ?? []),
    ...custom.surfaces.values(),
    ...custom.tools,
  ];
  const expectEngine = new ExpectEngine({
    surfaces,
    clock,
    redact: (value, options) => {
      const secrets = [
        ...redactions,
        config.conductorToken,
        ...Object.values(config.actorTokens),
        ...Object.values(extensions.gateway?.secrets ?? {}),
      ];
      return pages
        ? pages.redactEvidence(value, secrets, options)
        : redactExpectEvidence(value, secrets, options);
    },
  });
  const stage = createStageApp({
    ...extensions,
    tokens: config,
    watch: config.watchToken
      ? {
          token: config.watchToken,
          frames: async (signal) => {
            const frames: { view: string; png: string; masked?: boolean }[] = [];
            for (const entry of pages?.list() ?? []) {
              const page = pages!.entry(entry.view, entry.actor).page;
              const { buffer: png, masked } = await maskedScreenshot(page, { type: "png", signal });
              if (png.length > 4 * 1_048_576) throw new Error("Screen too large");
              frames.push({ view: entry.view, masked, png: png.toString("base64") });
            }
            return frames;
          },
        }
      : undefined,
    log,
    clock,
    drivers: {
      ...(surfaces.length ? { expect: expectEngine.expect } : {}),
      ...pages?.drivers,
      ...recording?.drivers,
      ...extensions.drivers,
      ...(pages && telegram
        ? ({
            openView: async (request, context) => {
              if (request.type === "provider") {
                const adapter = custom.surfaces.get(request.surface);
                if (!adapter || !Object.hasOwn(config.actorTokens, request.actor))
                  throw new StageError(400, "provider_unavailable", "No provider for this view");
                if (
                  customViews.has(request.view) ||
                  pages.list().some((view) => view.view === request.view)
                )
                  throw new StageError(409, "duplicate_view", "View is already open");
                assertPageUrl(request.url, pages.config);
                customViews.set(request.view, adapter);
                try {
                  const response = await adapter.openView(request, context);
                  if (response.view !== request.view || response.actor !== request.actor)
                    throw new StageError(
                      500,
                      "invalid_provider_view",
                      "Provider returned an unrelated view"
                    );
                  assertPageUrl(response.url, pages.config);
                  return response;
                } catch {
                  customViews.delete(request.view);
                  await adapter.closeView({ view: request.view }, context).catch(() => {});
                  throw new StageError(502, "provider_view_failed", "Provider view failed to open");
                }
              }
              if (customViews.has(request.view))
                throw new StageError(409, "duplicate_view", "View is already open");
              if (
                request.type === "rendered" &&
                request.source &&
                (!discord || request.template !== "chat")
              )
                throw new StageError(
                  400,
                  "discord_unavailable",
                  "Discord observer is not configured"
                );
              if (request.type === "rendered" && request.email) {
                if (!email || request.template !== "email" || request.source || request.telegram)
                  throw new StageError(
                    400,
                    "email_config",
                    "Email requires a configured email view"
                  );
                if (
                  pages
                    .list()
                    .some(
                      (view) =>
                        view.actor !== request.actor &&
                        pages.entry(view.view).email?.address.toLowerCase() ===
                          request.email!.address.toLowerCase()
                    )
                )
                  throw new StageError(
                    400,
                    "email_shared",
                    "Email inboxes must be private to one actor"
                  );
              }
              if (request.type === "rendered" && request.template === "telegram") {
                if (!Object.hasOwn(config.actorTokens, request.actor))
                  throw new StageError(403, "actor_forbidden", "Unknown actor");
                if (config.page?.target === "prod")
                  throw new StageError(
                    403,
                    "prod_forbidden",
                    "Telegram requires a non-production target"
                  );
                if (request.telegram) {
                  redactions.push(request.telegram.token);
                  pages.addPixelSecrets([request.telegram.token]);
                  recording?.addRedactions([request.telegram.token]);
                }
                return telegram.open(request, context);
              }
              if (request.type === "rendered" && request.telegram)
                throw new StageError(
                  400,
                  "telegram_config",
                  "Private Telegram configuration requires a Telegram view"
                );
              return (extensions.drivers?.openView ?? pages.drivers.openView)(request, context);
            },
            closeView: async (request, context) => {
              const adapter = customViews.get(request.view);
              if (adapter) {
                const response = await adapter.closeView(request, context);
                customViews.delete(request.view);
                return response;
              }
              const response = await (extensions.drivers?.closeView ?? pages.drivers.closeView)(
                request,
                context
              );
              telegram.forget(request.view);
              return response;
            },
          } satisfies Partial<StageDrivers>)
        : {}),
      ...(pages &&
        recording && {
          flushArtifacts: async (request, context) => {
            const flush = extensions.drivers?.flushArtifacts ?? recording.drivers.flushArtifacts;
            if (
              request.destination.type === "signed-urls" &&
              (request.destination.snapshot || Object.keys(request.destination.urls).length)
            )
              return flush(request, context);
            try {
              await pages.flushDiagnostics(context);
            } catch (error) {
              await flush(request, context);
              throw error;
            }
            return flush(request, context);
          },
        }),
      setStep: async (request, context) => {
        await pages?.drivers.setStep?.(request, context);
        await recording?.drivers.setStep(request, context);
        await extensions.drivers?.setStep?.(request, context);
        return { ...request };
      },
    },
    redactions,
    onRedactions: (values) => {
      redactions.push(...values.filter((value) => !redactions.includes(value)));
      pages?.addRedactions(values);
      recording?.addRedactions(values);
      extensions.onRedactions?.(values);
    },
    gateway: {
      permissions: config.page?.permissions,
      exploreSteps: config.page?.exploreSteps,
      secrets: systemSecrets,
      ...extensions.gateway,
      surfaces,
    },
  });
  const server = await new Promise<Server>((resolve, reject) => {
    const listening = serve(
      { fetch: stage.app.fetch, hostname: config.host, port: config.port },
      () => resolve(listening as Server)
    );
    listening.once("error", reject);
  });
  const { port } = server.address() as AddressInfo;
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  pages?.setRenderedOrigin(`http://${host}:${port}`);
  return {
    url: `http://${host}:${port}`,
    log,
    close: async () => {
      stage.close();
      const failures: unknown[] = [];
      for (const [view, adapter] of customViews) {
        try {
          await adapter.closeView(
            { view },
            {
              signal: AbortSignal.timeout(5000),
              emit: (event) => log.append(event),
            }
          );
        } catch (error) {
          failures.push(error);
        }
      }
      customViews.clear();
      try {
        await pages?.close();
      } catch (error) {
        failures.push(error);
      }
      try {
        await recording?.close();
      } catch (error) {
        failures.push(error);
      }
      // Let the ended streams flush their last bytes first.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // A kept-alive client socket Node does not count as idle would hold
        // close() open until the client drops it; the run is over, so cut it.
        server.closeAllConnections();
      });
      if (failures.length) throw new AggregateError(failures, "Stage recording cleanup failed");
    },
  };
}
