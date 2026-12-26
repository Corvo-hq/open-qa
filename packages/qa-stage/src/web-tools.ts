import { playwrightTarget } from "./playwright-target";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { replayLocator, verifyReplayCrop } from "./page-replay";
import { pixelCoordinates, movePointer, pixelTarget, saveTargetCrop } from "./page-pixels";
import { errors, type Locator, type Page } from "playwright";
import {
  idSchema,
  webToolNames,
  type ActionTarget,
  type JsonObject,
} from "@corvo/qa-engine/protocol";
import type { PageViews } from "./page-views";
import { StageError } from "./drivers";
import { boundedToolText } from "./tool-limits";
import { diagnosticUrl } from "./page-diagnostics";
import { deniedNavigations, assertPageUrl } from "./page-policy";
import type { ToolCommand, ToolContext, ToolOutput } from "./surface-adapter";

export interface PixelFallback {
  execute(
    action: { tool: string; args: JsonObject; target: ActionTarget },
    page: Page,
    context: ToolContext
  ): Promise<ToolOutput>;
}
const refSchema = z.string().regex(/^(?:f\d+)?e\d+$/);
const view = { view: idSchema };
const element = { ...view, ref: refSchema };
const schemas = {
  web_goto: z.strictObject({ ...view, url: z.url() }),
  web_back: z.strictObject(view),
  web_reload: z.strictObject(view),
  web_click: z.strictObject(element),
  web_fill: z.strictObject({ ...element, value: z.string() }),
  web_press: z.strictObject({ ...element, key: z.string().min(1).max(100) }),
  web_select: z.strictObject({ ...element, values: z.array(z.string()).min(1).max(100) }),
  web_scroll: z.strictObject({
    ...view,
    ref: refSchema.optional(),
    targetRef: refSchema.optional(),
    deltaX: z.number().finite().min(-10000).max(10000).default(0),
    deltaY: z.number().finite().min(-10000).max(10000),
  }),
  web_wait_for: z
    .strictObject({
      ...view,
      ref: refSchema.optional(),
      text: z.string().min(1).max(2000).optional(),
    })
    .refine((value) => Boolean(value.ref) !== Boolean(value.text), "Provide either ref or text"),
  web_open_window: z.strictObject({ ...view, newView: idSchema, url: z.url() }),
} satisfies Record<(typeof webToolNames)[number], z.ZodType>;

async function visiblePoint(locator: Locator, page: Page, context: ToolContext) {
  if (!(await locator.isVisible())) return undefined;
  const intersection = await locator.evaluate(
    (node) =>
      new Promise<{ x: number; y: number; width: number; height: number } | undefined>(
        (resolve) => {
          const observer = new IntersectionObserver(([entry]) => {
            observer.disconnect();
            if (!entry?.isIntersecting || entry.intersectionRatio <= 0) return resolve(undefined);
            const rect = entry.intersectionRect;
            const bounds = entry.boundingClientRect;
            resolve({
              x: rect.left - bounds.left,
              y: rect.top - bounds.top,
              width: rect.width,
              height: rect.height,
            });
          });
          observer.observe(node);
        }
      ),
    undefined,
    { signal: context.signal }
  );
  const box = await locator.boundingBox();
  const viewport = page.viewportSize()!;
  if (!intersection || !box) return undefined;
  const left = Math.max(0, box.x + intersection.x),
    right = Math.min(viewport.width, box.x + intersection.x + intersection.width);
  const top = Math.max(0, box.y + intersection.y),
    bottom = Math.min(viewport.height, box.y + intersection.y + intersection.height);
  if (right <= left || bottom <= top) return undefined;
  return { x: (left + right) / 2, y: (top + bottom) / 2 };
}
export async function describeTarget(
  locator: Locator,
  ref: string | undefined,
  context: ToolContext
): Promise<Extract<ActionTarget, { layer: "semantic" }>> {
  const tree: unknown = await locator.ariaSnapshotJSON({ mode: "ai", signal: context.signal });
  const node =
    z
      .array(z.object({ role: z.string().optional(), name: z.string().optional() }))
      .parse(tree)[0] ?? {};
  const label = await locator.evaluate(
    (el) => {
      const labels = "labels" in el ? (el as HTMLInputElement).labels : undefined;
      return (
        el.getAttribute("aria-label") ??
        (labels ? [...labels].map((item) => item.textContent ?? "").join(" ") : "")
      );
    },
    undefined,
    { signal: context.signal }
  );
  return {
    layer: "semantic",
    ...(ref ? { ref } : {}),
    ...(node.role ? { role: node.role.slice(0, 256) } : {}),
    ...(node.name ? { name: node.name.slice(0, 512) } : {}),
    ...(label ? { label: label.slice(0, 512) } : {}),
  };
}

const browserErrors: Record<string, string> = {
  url_forbidden:
    "The requested URL is outside the QA target policy. The current page has not changed.",
  stale_ref: "Element ref is no longer available; read a new snapshot",
  timeout: "Browser action timed out",
  canceled: "Browser action canceled",
  browser_closed: "Browser view closed",
  navigation_aborted: "Browser navigation was interrupted",
  view_limit: "Browser view limit reached",
  view_exists: "View already exists",
  view_open_failed: "Could not open browser view",
};
function actionError(error: unknown, page?: Page) {
  const code =
    error instanceof StageError &&
    (browserErrors[error.code] || error.code === "replay_target_changed")
      ? error.code
      : error instanceof errors.TimeoutError
        ? "timeout"
        : page?.isClosed() || (error instanceof Error && error.name === "TargetClosedError")
          ? "browser_closed"
          : error instanceof Error && error.message.includes("net::ERR_ABORTED")
            ? "navigation_aborted"
            : "web_action_failed";
  return {
    code,
    message:
      browserErrors[code] ??
      (code === "replay_target_changed"
        ? "Replay target changed or is ambiguous"
        : "Browser action failed"),
  };
}
async function resultSnapshot(
  views: PageViews,
  view: string,
  context: ToolContext
): Promise<JsonObject> {
  try {
    const { text, truncated } = boundedToolText(
      await views.snapshot(view, context),
      context.recordPlaywright
    );
    return { snapshot: text, truncated };
  } catch {
    // Evidence collection cannot undo an action that already completed.
    return { snapshotError: "snapshot_unavailable" };
  }
}

export function webTools(views: PageViews, fallback?: PixelFallback): ToolCommand[] {
  return webToolNames.map((tool) => ({
    name: tool,
    description:
      tool === "web_scroll"
        ? "Scroll the page or ref; optionally verify targetRef in the viewport. A moved scroll with an unverified target reports target_not_visible; only no movement permits pixel fallback."
        : tool === "web_open_window"
          ? "Open an independent view with a copy of this actor's current login state"
          : tool.replaceAll("_", " "),
    scope: "view" as const,
    inputSchema: schemas[tool],
    captureTarget: (args, context) =>
      views.run(context.view!, context, async (page, context) => {
        if (typeof args.ref !== "string") return undefined;
        const locator = context.replay
          ? await replayLocator(page, context)
          : page.getByRef(args.ref);
        const target = await describeTarget(locator, undefined, context);
        const point = await visiblePoint(locator, page, context);
        if (!point) return target;
        const coordinates = pixelCoordinates(page);
        const crop = await saveTargetCrop(
          page,
          pixelTarget(page, point.x * coordinates.scale.x, point.y * coordinates.scale.y),
          views.dir,
          context
        ).catch(() => {
          context.signal?.throwIfAborted();
          return {};
        });
        return { ...target, point, viewport: page.viewportSize()!, ...crop };
      }),
    execute: async (args, context) => {
      const diagnostics = views.entry(context.view!, context.actor).diagnostics;
      const operationId = randomUUID();
      const startedMs = diagnostics.elapsed();
      const page = views.entry(context.view!, context.actor).page;
      const pagePathHash = views.pagePathHash(page.url());
      const safeUrl = diagnosticUrl(page.url());
      const pagePath = URL.canParse(safeUrl) ? new URL(safeUrl).pathname : "/";
      const recording: JsonObject = {};
      const beforeUrl = page.url();
      const deniedBefore = deniedNavigations(page);
      const result = await views
        .run(context.view!, context, async (page, context) => {
          const opts = {
            signal: context.signal,
            ...(context.replay && tool !== "web_wait_for" ? { timeout: 5000 } : {}),
          };
          let target: ActionTarget = {
            layer: "semantic",
            role: "document",
            name: page.url().slice(0, 512),
          };
          let attempts = 1;
          try {
            const ref = typeof args.ref === "string" ? args.ref : undefined;
            let locator = ref ? page.getByRef(ref) : undefined;
            if (context.replay && ref) {
              try {
                locator = await replayLocator(page, context, tool === "web_wait_for");
              } catch (error) {
                context.signal?.throwIfAborted();
                // Multiple candidates never justify reusing an old point.
                const target = context.replay.target;
                if (error instanceof StageError || tool !== "web_click" || !target) throw error;
                const pixel = await verifyReplayCrop(page, context);
                await movePointer(page, pixel);
                await page.mouse.click(pixel.point.x, pixel.point.y);
                return {
                  data: { ...(await resultSnapshot(views, context.view!, context)), attempts: 1 },
                  target: pixel,
                };
              }
            }
            const fallbackResult = async (): Promise<ToolOutput> => {
              if (context.level === "semantic")
                return {
                  data: { attempts: 2 },
                  target,
                  error: {
                    code: "verification_failed",
                    message: "Semantic verification failed after two attempts",
                  },
                };
              if (fallback) {
                const result = await fallback.execute({ tool, args, target }, page, context);
                if (!result.error && result.target?.layer !== "pixel")
                  throw new Error("Pixel fallback must report its actual layer");
                return {
                  ...result,
                  target: result.target ?? target,
                  data: {
                    ...result.data,
                    ...(await resultSnapshot(views, context.view!, context)),
                    attempts: 2,
                  },
                };
              }
              return {
                data: { attempts: 2 },
                target,
                error: {
                  code: "pixel_fallback_required",
                  message:
                    "Semantic verification failed after two attempts; use pixel tools for this step",
                },
              };
            };
            if (tool === "web_wait_for") {
              locator = locator ?? page.getByText(String(args.text), { exact: true }).first();
              await locator.waitFor({ state: "visible", ...opts });
            }
            if (locator && !(await locator.count()))
              throw new StageError(400, "stale_ref", browserErrors.stale_ref!);
            if (locator) target = await describeTarget(locator, ref, context);
            if (context.recordPlaywright && locator && target.layer === "semantic")
              recording.locator = await playwrightTarget(
                locator,
                page,
                target.role ?? "",
                target.name ?? ""
              );
            if (context.recordPlaywright && tool === "web_goto")
              recording.linkToDestination = await page
                .locator("a[href]")
                .evaluateAll(
                  (links, url) => links.some((a) => (a as HTMLAnchorElement).href === url),
                  String(args.url)
                );
            if (locator && tool !== "web_scroll") {
              let point;
              for (attempts = 1; attempts <= 2; attempts++) {
                await locator.scrollIntoViewIfNeeded(opts);
                point = await visiblePoint(locator, page, context);
                if (point) break;
                await views.snapshot(context.view!, context);
              }
              if (!point) return fallbackResult();
              target = { ...target, point, viewport: page.viewportSize()! };
              if (tool !== "web_wait_for") {
                try {
                  const coordinates = pixelCoordinates(page);
                  Object.assign(
                    target,
                    await saveTargetCrop(
                      page,
                      pixelTarget(
                        page,
                        point.x * coordinates.scale.x,
                        point.y * coordinates.scale.y
                      ),
                      views.dir,
                      context
                    )
                  );
                } catch {
                  /* Missing visual evidence disables later pixel fallback. */
                }
              }
            }
            switch (tool) {
              case "web_goto":
                assertPageUrl(String(args.url), views.config);
                await page.goto(String(args.url), { waitUntil: "domcontentloaded", ...opts });
                break;
              case "web_back":
                await page.goBack({ waitUntil: "domcontentloaded", ...opts });
                break;
              case "web_reload":
                await page.reload({ waitUntil: "domcontentloaded", ...opts });
                break;
              case "web_click":
                await locator!.click(opts);
                if (
                  context.recordPlaywright &&
                  target.layer === "semantic" &&
                  target.role === "link" &&
                  page.url() === beforeUrl
                ) {
                  const href = (recording.locator as JsonObject | undefined)?.href;
                  if (
                    typeof href === "string" &&
                    URL.canParse(href, beforeUrl) &&
                    new URL(href, beforeUrl).href !== beforeUrl
                  )
                    await page
                      .waitForURL((url) => url.href !== beforeUrl, {
                        timeout: 3000,
                        signal: context.signal,
                      })
                      .catch((error) => {
                        if (!(error instanceof errors.TimeoutError)) throw error;
                      });
                }
                break;
              case "web_fill":
                await locator!.fill(String(args.value), opts);
                break;
              case "web_press":
                await locator!.press(String(args.key), opts);
                break;
              case "web_select":
                await locator!.selectOption(args.values as string[], opts);
                break;
              case "web_scroll": {
                const scrollable = locator ?? page.locator("html");
                const targetRef = typeof args.targetRef === "string" ? args.targetRef : undefined;
                const required = targetRef ? page.getByRef(targetRef) : locator;
                if (required) target = await describeTarget(required, targetRef ?? ref, context);
                let verified = false;
                for (attempts = 1; attempts <= 2; attempts++) {
                  const moved = await scrollable.evaluate(
                    (el, delta) => {
                      const node = delta.window ? document.scrollingElement! : el;
                      const before = { x: node.scrollLeft, y: node.scrollTop };
                      node.scrollBy({ left: delta.x, top: delta.y, behavior: "instant" });
                      return node.scrollLeft !== before.x || node.scrollTop !== before.y;
                    },
                    { x: Number(args.deltaX), y: Number(args.deltaY), window: !ref },
                    opts
                  );
                  await resultSnapshot(views, context.view!, context);
                  const point = required
                    ? await visiblePoint(required, page, context).catch(() => undefined)
                    : undefined;
                  if (moved) {
                    if (required && !point) {
                      attempts = 2;
                      const corrected = await required
                        .scrollIntoViewIfNeeded(opts)
                        .then(() => visiblePoint(required, page, context))
                        .catch(() => undefined);
                      if (!corrected)
                        return {
                          data: {
                            ...(await resultSnapshot(views, context.view!, context)),
                            attempts,
                            verification: "target_not_visible",
                          },
                          target,
                        };
                      target = { ...target, point: corrected, viewport: page.viewportSize()! };
                    } else if (point) target = { ...target, point, viewport: page.viewportSize()! };
                    verified = true;
                    break;
                  }
                }
                if (!verified) return fallbackResult();
                break;
              }
              case "web_open_window": {
                assertPageUrl(String(args.url), views.config);
                const source = views.entry(context.view!, context.actor);
                const state = await source.context.storageState();
                const opened = await views.openWindow(
                  source,
                  {
                    actor: context.actor,
                    view: String(args.newView),
                    type: "page",
                    url: String(args.url),
                    storageState: state,
                    device: source.info.browserSettings && {
                      preset: source.info.browserSettings.preset,
                      viewport: source.info.browserSettings.viewport,
                      userAgent: source.info.browserSettings.userAgent,
                      hasTouch: source.info.browserSettings.hasTouch,
                      isMobile: source.info.browserSettings.isMobile,
                      locale: source.info.browserSettings.locale,
                      colorScheme: source.info.browserSettings.colorScheme,
                      deviceScaleFactor: source.info.browserSettings.deviceScaleFactor,
                    },
                    viewport: page.viewportSize()!,
                  },
                  {
                    signal: context.signal ?? new AbortController().signal,
                    emit: (event) => {
                      if (!context.emit) throw new Error("View events require an event sink");
                      const { by: _by, ...input } = event;
                      return context.emit(input);
                    },
                  }
                );
                return {
                  data: {
                    view: opened.view,
                    ...(await resultSnapshot(views, opened.view, context)),
                  },
                  target,
                };
              }
            }
            return {
              data: { ...(await resultSnapshot(views, context.view!, context)), attempts },
              target,
            };
          } catch (error) {
            if (context.signal?.aborted) throw error;
            return {
              data: {},
              target,
              error: actionError(error, page),
            };
          }
        })
        .catch((error): ToolOutput => ({ data: {}, error: actionError(error) }));
      if (deniedNavigations(page) > deniedBefore)
        result.error = {
          code: "url_forbidden",
          message:
            "Navigation was blocked by the QA target policy. The page may be incomplete. Use web_goto to reopen it.",
        };
      diagnostics.recordOperation({
        operationId,
        operation: tool,
        outcome: result.error ? "failed" : "passed",
        startedMs,
        durationMs: diagnostics.elapsed() - startedMs,
        ...(typeof args.ref === "string" && { ref: args.ref }),
        ...(tool === "web_wait_for" && {
          wait: {
            state: "visible",
            text: typeof args.text === "string" && args.text.length <= 240 ? args.text : null,
          },
        }),
        ...(result.error && { error: result.error.code }),
        lastState: { url: diagnosticUrl(page.url()), closed: page.isClosed() },
      });
      return {
        ...result,
        evidence: {
          ...result.evidence,
          ...(context.recordPlaywright && { ...recording, arrivedUrl: page.url() }),
          browserOperationId: operationId,
          pagePathHash,
          pagePath,
        },
      };
    },
  }));
}
