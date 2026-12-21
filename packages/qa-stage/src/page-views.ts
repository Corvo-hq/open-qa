import { maskedScreenshot, setScreenshotPolicy, validMaskSelector } from "./screenshot-mask";
import { pixelStateSecrets } from "./pixel-state-secrets";
import { BrowserPool, type BrowserLease, type BrowserCloseReason } from "./browser-pool";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  devices,
  type Browser,
  type BrowserContext,
  type Frame,
  type JSHandle,
  type Page,
} from "playwright";
import sharp from "sharp";
import type { ViewObservation } from "./surface-adapter";
import { unsupportedWebStorage, observedWebDeviceSchema } from "@corvo/qa-engine/protocol";
import type {
  JsonObject,
  WebPopupPolicy,
  OpenViewRequest,
  OpenViewResponse,
  RenderViewRequest,
} from "@corvo/qa-engine/protocol";
import { StageError, type DriverContext, type StageDrivers } from "./drivers";
import {
  assertPageUrl,
  assertWindowOrigin,
  installPagePolicy,
  installRedirectPolicy,
  storageStateSchema,
  type PageConfig,
} from "./page-policy";
import type { ToolContext, ViewDriver, SurfaceAdapter } from "./surface-adapter";
import { pixelScreenshot } from "./page-pixels";
import { screenTools, screenshotFallback } from "./screen-tools";
import { webTools, type PixelFallback } from "./web-tools";
import { PageDiagnostics, diagnosticUrl } from "./page-diagnostics";
import { webExpect } from "./web-expect";
import {
  browserStateSecrets,
  redactExpectEvidence,
  type RedactionOptions,
} from "./expect-evidence";

import { RENDERED_PATH, renderContent } from "./rendered";

export const MAX_PAGE_VIEWS_PER_ACTOR = 4;
export const MAX_PAGE_VIEWS_PER_STAGE = 8;
const MAX_DIAGNOSTIC_VIEWS = 16;
export { BROWSER_ENVIRONMENT_KEYS } from "./browser-pool";
export const PAGE_VIEWPORT = { width: 1568, height: 980 };
export interface PageView {
  info: OpenViewResponse;
  browser: Browser;
  context: BrowserContext;
  close(): Promise<void>;
  closeReason?: BrowserCloseReason;
  page: Page;
  emit: DriverContext["emit"];
  diagnostics: PageDiagnostics;
  evidenceId: string;
  popup?: WebPopupPolicy;
  owner?: PageView;
  template?: "chat" | "email" | "telegram";
  email?: { address: string };
  source?: { surface: "discord"; channel: string };
}
export interface PageViewLifecycle {
  prepare(
    entry: PageView,
    storage?: { cookies: { value: string }[]; origins: { localStorage: { value: string }[] }[] }
  ): Promise<void>;
  closing(view: string): Promise<void>;
}
export class PageViews implements ViewDriver {
  private readonly visualChecks = new Set<string>();
  private readonly evidenceViews: PageView[] = [];
  private readonly entries = new Map<string, PageView>();
  private readonly opening = new Map<string, string>();
  private readonly pool = new BrowserPool(
    (browser, reason) => {
      for (const entry of this.entries.values())
        if (entry.browser === browser) this.retire(entry, reason);
    },
    async (browser, closing) => {
      await Promise.allSettled(
        [...this.entries.values()]
          .filter((entry) => entry.browser === browser && entry.context !== closing)
          .map((entry) => this.lifecycle?.closing(entry.info.view))
      );
    }
  );
  private readonly launches = new Set<Promise<unknown>>();
  private readonly steps = new Map<string, string>();
  private readonly stateValues = new Set<string>();
  private readonly frameStorage = new WeakMap<Frame, Promise<JSHandle<Map<string, string>>>>();
  private readonly pixelValues = new Set<string>();
  private droppedViews = 0;
  private stopped = false;
  private renderedUrl?: string;
  addRedactions(values: readonly string[]) {
    for (const value of values) {
      if (!value) continue;
      this.stateValues.add(value);
      this.pixelValues.add(value);
    }
  }
  setRenderedOrigin(origin: string) {
    this.renderedUrl = new URL(RENDERED_PATH, origin).href;
  }
  async render(request: RenderViewRequest, driver: DriverContext) {
    const { view, content } = request;
    const entry = this.entry(view);
    if (entry.template !== content.template)
      throw new StageError(
        400,
        "template_mismatch",
        "Content must match the rendered view template"
      );
    return this.run(
      view,
      { actor: entry.info.actor, signal: driver.signal },
      async (page, context) => {
        await renderContent(page, content, context.signal);
        return { view, rendered: true as const };
      }
    );
  }
  readonly surface: SurfaceAdapter;
  readonly drivers: Pick<StageDrivers, "openView" | "renderView" | "closeView" | "setStep">;

  constructor(
    readonly config: PageConfig,
    readonly dir: string,
    private readonly actors: readonly string[],
    fallback?: PixelFallback,
    private readonly lifecycle?: PageViewLifecycle
  ) {
    this.surface = {
      name: "web",
      views: this.filteredViews(false),
      tools: [...webTools(this, fallback ?? screenshotFallback), ...screenTools(this, dir)],
      expect: webExpect(this),
    };
    this.drivers = {
      setStep: async (request, context) => {
        context.signal.throwIfAborted();
        if (!this.actors.includes(request.actor))
          throw new StageError(403, "actor_forbidden", "Unknown actor");
        if (request.step === undefined) this.steps.delete(request.actor);
        else this.steps.set(request.actor, request.step);
        for (const entry of this.entries.values())
          if (entry.info.actor === request.actor) entry.diagnostics.start(request.step);
        return { ...request };
      },
      openView: (request, context) => this.open(request, context),
      renderView: (request, context) => this.render(request, context),
      closeView: async ({ view }, context) => {
        const entry = this.entry(view);
        entry.emit = context.emit;
        try {
          await this.closeChildren(entry, context);
          await this.lifecycle?.closing(view);
        } finally {
          await entry.close();
        }
        return { view, closed: true, ...(entry.closeReason && { reason: entry.closeReason }) };
      },
    };
  }
  rememberState(state: Awaited<ReturnType<BrowserContext["storageState"]>>) {
    this.rememberEntries(state.cookies, true);
    for (const origin of state.origins) this.rememberEntries(origin.localStorage, false);
  }
  private rememberEntries(entries: { name: string; value: string }[], cookie: boolean) {
    for (const item of entries) {
      for (const value of browserStateSecrets(item.value)) this.stateValues.add(value);
      for (const value of pixelStateSecrets(item.name, item.value, cookie))
        this.pixelValues.add(value);
    }
  }
  private forgetFrame(frame: Frame) {
    const handle = this.frameStorage.get(frame);
    this.frameStorage.delete(frame);
    void handle?.then((seen) => seen.dispose()).catch(() => {});
  }
  private async refreshPixelValues(page: Page) {
    // Keep successful sources even if another frame detaches or denies storage.
    const reads = await Promise.allSettled([
      page
        .context()
        .cookies()
        .then((cookies) => this.rememberEntries(cookies, true)),
      ...page.frames().map(async (frame) => {
        let handle = this.frameStorage.get(frame);
        if (!handle) {
          handle = frame.evaluateHandle(() => new Map<string, string>());
          this.frameStorage.set(frame, handle);
        }
        try {
          // Only transfer changed entries. A frame can hold several MB of cart
          // data that text evidence still needs to redact, even after rotation.
          const changes = await (
            await handle
          ).evaluate((seen) => {
            const entries: [string, string][] = Object.entries(localStorage);
            const changed = entries.filter(([key, value]) => seen.get(key) !== value);
            seen.clear();
            for (const [key, value] of entries) seen.set(key, value);
            return changed.map(([name, value]) => ({ name, value }));
          });
          this.rememberEntries(changes, false);
        } catch (error) {
          if (handle === this.frameStorage.get(frame)) this.forgetFrame(frame);
          throw error;
        }
      }),
    ]);
    if (reads.some((read) => read.status === "rejected")) throw new Error("Storage unavailable");
  }
  redactEvidence(
    value: JsonObject[string],
    secrets: Iterable<string> = [],
    options?: RedactionOptions
  ): JsonObject[string] {
    return redactExpectEvidence(value, [...this.stateValues, ...secrets], options);
  }
  private retire(entry: PageView, reason?: BrowserCloseReason) {
    if (this.entries.get(entry.info.view) !== entry) return;
    entry.closeReason = reason;
    this.entries.delete(entry.info.view);
    for (const child of this.entries.values())
      if (child.owner === entry) void child.close().catch(() => {});
    try {
      entry.emit({
        kind: "view_closed",
        by: "conductor",
        view: entry.info.view,
        ...(reason && { reason }),
      });
    } catch {
      // The server's event sink marks recording unhealthy. Never throw from
      // Playwright's disconnected event or leave a dead view occupying a slot.
    }
  }
  list(): OpenViewResponse[] {
    return [...this.entries.values()].map(({ info: { isolation: _isolation, ...info }, page }) => ({
      ...info,
      viewport: { ...info.viewport! },
      url: page.url(),
    }));
  }
  filteredViews(discord: boolean): ViewDriver {
    return {
      list: () => this.list().filter((view) => !!this.entry(view.view).source === discord),
      observe: (view, context) => this.observe(view, context),
      snapshot: (view, context) => this.snapshot(view, context),
      screenshot: (view, context) => this.screenshot(view, context),
      text: (view, context) => this.text(view, context),
    };
  }
  entry(view: string, actor?: string): PageView {
    const entry = this.entries.get(view);
    if (!entry || (actor && entry.info.actor !== actor))
      throw new StageError(403, "view_forbidden", "View is not available to this actor");
    return entry;
  }
  open(request: OpenViewRequest, context: DriverContext): Promise<OpenViewResponse> {
    if (request.type === "provider")
      return Promise.reject(
        new StageError(400, "provider_unavailable", "No provider for this view")
      );
    const pending = this.openPage(request, context);
    this.launches.add(pending);
    void pending.finally(() => this.launches.delete(pending)).catch(() => {});
    return pending;
  }
  private async openPage(
    request: Exclude<OpenViewRequest, { type: "provider" }>,
    driver: DriverContext,
    owner?: PageView
  ): Promise<OpenViewResponse> {
    driver.signal.throwIfAborted();
    if (this.stopped) throw new StageError(503, "stage_stopping", "Stage is stopping");
    if (!this.actors.includes(request.actor))
      throw new StageError(403, "actor_forbidden", "Unknown actor");
    if (this.entries.has(request.view) || this.opening.has(request.view))
      throw new StageError(409, "view_exists", "View already exists");
    const actorCount =
      [...this.entries.values()].filter((entry) => entry.info.actor === request.actor).length +
      [...this.opening.values()].filter((actor) => actor === request.actor).length;
    if (
      actorCount >= MAX_PAGE_VIEWS_PER_ACTOR ||
      this.entries.size + this.opening.size >= MAX_PAGE_VIEWS_PER_STAGE
    )
      throw new StageError(429, "view_limit", "Browser view limit reached");
    const url = request.type === "page" ? request.url : this.renderedUrl;
    if (!url) throw new StageError(503, "rendered_unavailable", "Rendered page is not configured");
    if (request.type === "page") assertPageUrl(url, this.config);
    const windowOrigins = owner
      ? (owner.popup?.allowedOrigins ?? [new URL(owner.page.url()).origin])
      : undefined;
    assertWindowOrigin(url, windowOrigins);
    if (
      request.type === "page" &&
      request.storageState &&
      unsupportedWebStorage(request.storageState)
    )
      throw new StageError(
        400,
        "unsupported_storage_state",
        "Browser storage state import is blocked for IndexedDB and sessionStorage"
      );
    const parsed =
      request.type !== "page" || request.storageState === undefined
        ? undefined
        : storageStateSchema.safeParse(request.storageState);
    if (parsed && !parsed.success)
      throw new StageError(400, "invalid_storage_state", "Invalid browser storage state");
    if (parsed?.data) this.rememberState(parsed.data);
    this.opening.set(request.view, request.actor);
    const isolation =
      request.isolation ??
      owner?.info.isolation ??
      this.config.isolation ??
      (this.config.headed ? "process" : "context");
    let lease: BrowserLease | undefined;
    let context: BrowserContext | undefined;
    let entry: PageView | undefined;
    let closing: Promise<void> | undefined;
    const dispose = async () => {
      try {
        if (context && lease)
          await lease.closeContext(context, this.config.contextCloseTimeoutMs ?? 5000);
      } finally {
        if (entry) this.retire(entry);
        await lease?.release();
      }
    };
    const close = () => (closing ??= dispose());
    const cancelOpen = () => void close().catch(() => {});
    try {
      lease = await this.pool.acquire(request.actor, isolation, this.config);
      const { browser } = lease;
      driver.signal.throwIfAborted();
      const device = request.type === "page" ? request.device : undefined;
      const preset = device?.preset ?? "desktop";
      const mobile = preset === "mobile" ? devices["Pixel 7"]! : undefined;
      const viewport = device?.viewport ?? request.viewport ?? mobile?.viewport ?? PAGE_VIEWPORT;
      const hasTouch = device?.hasTouch ?? mobile?.hasTouch ?? false;
      const isMobile = device?.isMobile ?? mobile?.isMobile ?? false;
      const colorScheme = device?.colorScheme ?? "light";
      context = await browser.newContext({
        viewport,
        userAgent: device?.userAgent ?? mobile?.userAgent,
        hasTouch,
        isMobile,
        locale: device?.locale,
        colorScheme,
        deviceScaleFactor: device?.deviceScaleFactor ?? mobile?.deviceScaleFactor ?? 1,
        storageState: parsed?.data,
        serviceWorkers: "block",
        acceptDownloads: false,
      });
      driver.signal.throwIfAborted();
      driver.signal.addEventListener("abort", cancelOpen, { once: true });
      context.setDefaultTimeout(this.config.timeoutMs);
      context.setDefaultNavigationTimeout(this.config.timeoutMs);
      const page = await context.newPage();
      for (const [index, selector] of (this.config.sensitiveSelectors ?? []).entries()) {
        // Validate against Chromium before loading the app or installing rrweb.
        if (!(await validMaskSelector(page, selector)))
          throw new StageError(
            400,
            "invalid_sensitive_selector",
            `Invalid sensitiveSelectors entry at index ${index}`
          );
      }
      page.on("framenavigated", (frame) => this.forgetFrame(frame));
      page.on("framedetached", (frame) => this.forgetFrame(frame));
      setScreenshotPolicy(page, this.pixelValues, this.config.sensitiveSelectors ?? [], () =>
        this.refreshPixelValues(page)
      );
      const diagnostics = new PageDiagnostics(page, this.steps.get(request.actor));
      const callbackOrigin = owner?.popup?.callbackOrigin;
      if (callbackOrigin)
        page.on("framenavigated", (frame) => {
          if (
            frame !== page.mainFrame() ||
            !URL.canParse(frame.url()) ||
            new URL(frame.url()).origin !== callbackOrigin
          )
            return;
          owner.diagnostics.recordOperation({
            operation: "web_callback",
            outcome: "passed",
            startedMs: owner.diagnostics.elapsed(),
            window: request.view,
            lastState: { url: diagnosticUrl(frame.url()), closed: page.isClosed() },
          });
        });
      if (request.type === "rendered") {
        await context.route("**/*", (route) => {
          const req = route.request();
          return req.url() === url &&
            req.method() === "GET" &&
            req.isNavigationRequest() &&
            req.frame() === page.mainFrame()
            ? route.continue()
            : route.abort("blockedbyclient");
        });
        await context.routeWebSocket("**/*", (socket) => socket.close());
      } else {
        await installPagePolicy(context, this.config, page, windowOrigins);
        await installRedirectPolicy(page, this.config, windowOrigins);
      }
      // Unmanaged popups cannot become hidden extra views; agents use web_open_window.
      context.on("page", (popup) => {
        void popup.close().catch(() => {});
      });
      const browserSettings =
        request.type === "page"
          ? observedWebDeviceSchema.parse({
              browser: "chromium",
              version: browser.version(),
              preset,
              viewport,
              isMobile,
              colorScheme,
              ...(await page.evaluate(() => ({
                userAgent: navigator.userAgent,
                locale: navigator.language,
                hasTouch: navigator.maxTouchPoints > 0,
                deviceScaleFactor: devicePixelRatio,
              }))),
            })
          : undefined;
      entry = {
        close,
        browser,
        context,
        page,
        emit: driver.emit,
        diagnostics,
        evidenceId: randomUUID(),
        owner,
        ...(request.type === "page" && { popup: request.popup }),
        ...(request.type === "rendered"
          ? { template: request.template, source: request.source, email: request.email }
          : {}),
        info: {
          isolation,
          actor: request.actor,
          view: request.view,
          type: request.type,
          url,
          viewport,
          ...(browserSettings && { browserSettings }),
        },
      };
      if (request.type === "page") {
        if (this.evidenceViews.length < MAX_DIAGNOSTIC_VIEWS) this.evidenceViews.push(entry);
        else this.droppedViews++;
      }
      await this.lifecycle?.prepare(entry, parsed?.data);
      await page.goto(url, { waitUntil: "domcontentloaded", signal: driver.signal });
      if (request.type === "page")
        this.rememberState(
          await context.storageState().catch(() => ({ cookies: [], origins: [] }))
        );
      driver.signal.throwIfAborted();
      if (this.stopped || (owner && this.entries.get(owner.info.view) !== owner))
        throw new Error("View owner is closing");
      const info: OpenViewResponse = {
        isolation,
        actor: request.actor,
        view: request.view,
        browser: `Chromium ${browser.version()}`,
        device: preset,
        type: request.type,
        url: page.url(),
        viewport,
        ...(browserSettings && { browserSettings }),
      };
      if (!lease.isAvailable())
        throw new StageError(410, "browser_closed", "Browser closed during view open");
      const eventUrl = new URL(info.url!);
      eventUrl.search = "";
      eventUrl.hash = "";
      driver.emit({
        kind: "view_opened",
        isolation,
        by: "conductor",
        actor: info.actor,
        view: info.view,
        type: request.type,
        url: eventUrl.href,
      });
      entry.info = info;
      this.opening.delete(request.view);
      this.entries.set(request.view, entry);
      return { ...info };
    } catch (error) {
      await close();
      if (error instanceof StageError) throw error;
      // Playwright errors can embed storageState and call arguments.
      throw new StageError(500, "view_open_failed", "Could not open browser view");
    } finally {
      driver.signal.removeEventListener("abort", cancelOpen);
      this.opening.delete(request.view);
    }
  }
  openWindow(
    source: PageView,
    request: Extract<OpenViewRequest, { type: "page" }>,
    context: DriverContext
  ) {
    const pending = this.openPage(request, context, source);
    this.launches.add(pending);
    void pending.finally(() => this.launches.delete(pending)).catch(() => {});
    return pending;
  }

  private async closeChildren(owner: PageView, context: DriverContext) {
    await Promise.all(
      [...this.entries.values()]
        .filter((entry) => entry.owner === owner)
        .map((entry) => this.drivers.closeView({ view: entry.info.view }, context))
    );
  }

  reserveVisualBaseline(attempt: string, check: string) {
    const id = JSON.stringify([attempt, check]);
    if (this.visualChecks.size >= 12 || this.visualChecks.has(id)) return false;
    this.visualChecks.add(id);
    return true;
  }

  async flushDiagnostics(context: DriverContext) {
    for (const entry of this.evidenceViews) {
      if (!entry.page.isClosed())
        this.rememberState(
          await entry.context.storageState().catch(() => ({ cookies: [], origins: [] }))
        );
    }
    for (const { info, evidenceId, diagnostics } of this.evidenceViews) {
      const documents = diagnostics.documents(this.droppedViews);
      for (const [index, { step, evidence }] of documents.entries()) {
        const path = `evidence/browser-${evidenceId}-${index}.json`;
        await mkdir(join(this.dir, "evidence"), { recursive: true });
        await writeFile(
          join(this.dir, path),
          JSON.stringify(this.redactEvidence(evidence, [], { full: true }))
        );
        context.emit({
          kind: "web_evidence",
          by: "system",
          actor: info.actor,
          view: info.view,
          ...(step !== undefined && { step }),
          path,
        });
      }
    }
  }

  async close() {
    this.stopped = true;
    await Promise.allSettled([...this.launches]);
    try {
      const results = await Promise.allSettled(
        [...this.entries.values()].map(async (entry) => {
          try {
            await this.lifecycle?.closing(entry.info.view);
          } finally {
            await entry.close();
          }
        })
      );
      for (const result of results) if (result.status === "rejected") throw result.reason;
    } finally {
      await this.pool.close();
    }
    this.entries.clear();
  }
  async run<T>(
    view: string,
    context: ToolContext,
    operation: (page: Page, context: ToolContext) => Promise<T>
  ): Promise<T> {
    if (context.signal?.aborted)
      throw new StageError(408, "canceled", "Browser operation canceled");
    const entry = this.entry(view, context.actor);
    const controller = new AbortController();
    let closing: Promise<void> | undefined;
    let interrupted: "canceled" | "timeout" | undefined;
    const abort = (reason: "canceled" | "timeout") => {
      interrupted ??= reason;
      controller.abort();
      closing ??= entry.close();
    };
    const cancel = () => abort("canceled");
    const timer = setTimeout(() => abort("timeout"), this.config.timeoutMs * 3);
    context.signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await operation(entry.page, { ...context, signal: controller.signal });
    } catch (error) {
      if (interrupted) throw new StageError(408, interrupted, "Browser operation interrupted");
      if (!entry.browser.isConnected() || entry.page.isClosed())
        throw new StageError(410, "browser_closed", "Browser view closed");
      throw error;
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener("abort", cancel);
      // Await termination before releasing the gateway's view queue.
      await closing;
    }
  }
  async snapshot(view: string, context: ToolContext) {
    return this.entry(view, context.actor).page.ariaSnapshot({
      mode: "ai",
      signal: context.signal,
    });
  }
  async screenshot(view: string, context: ToolContext) {
    return pixelScreenshot(this.entry(view, context.actor).page, context);
  }

  async text(view: string, context: ToolContext) {
    return this.entry(view, context.actor)
      .page.locator("body")
      .innerText({ signal: context.signal });
  }
  async observe(view: string, context: ToolContext): Promise<ViewObservation> {
    const page = this.entry(view, context.actor).page;
    const fingerprint = await this.snapshot(view, context);
    const { buffer, masked } = await maskedScreenshot(page, {
      type: "png",
      signal: context.signal,
    });
    const shot = `shots/${randomUUID()}.png`;
    await mkdir(join(this.dir, "shots"), { recursive: true });
    await writeFile(join(this.dir, shot), buffer);
    const thumbnail = new Uint8Array(
      await sharp(buffer).resize(32, 20, { fit: "fill" }).greyscale().raw().toBuffer()
    );
    return { shot, shotMasked: masked, fingerprint, thumbnail, pixels: buffer };
  }
}
