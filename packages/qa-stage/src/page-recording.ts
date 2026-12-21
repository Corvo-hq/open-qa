import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Request } from "playwright";
import type { Clock } from "@corvo/qa-engine";
import {
  rrwebEventSchema,
  replayManifestSchema,
  type RecordStartRequest,
  type ReplayManifest,
  type RrwebEvent,
} from "@corvo/qa-engine/protocol";
import { StageError, type StageDrivers } from "./drivers";
import type { EventInput } from "./event-log";
import type { PageView, PageViewLifecycle } from "./page-views";
import { ReplayAssetCache } from "./replay-assets";
import { flushReplayArtifacts } from "./replay-artifacts";
import { SignedArtifactSnapshots } from "./signed-artifacts";
import { writeAtomic } from "./replay-files";
import { ReplayPrivacy } from "./replay-privacy";
import { recorderVersion, recordingScript } from "./replay-script";
import { ReplayBudget, REPLAY_LIMITS } from "./replay-budget";
import { browserStateSecrets, redactExpectEvidence } from "./expect-evidence";
import { ReplayWriter } from "./replay-writer";

const messageSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("begin"),
    browserTime: z.number().finite().nonnegative(),
    url: z.string().url().max(8192).optional(),
  }),
  z.strictObject({
    kind: z.literal("events"),
    document: z.string(),
    events: z.array(rrwebEventSchema).max(1000),
  }),
]);
type ViewManifest = Extract<ReplayManifest, { schemaVersion: 2 }>["views"][number];
interface RecordingView {
  entry: PageView;
  state: "idle" | "starting" | "recording" | "interrupted";
  writer?: ReplayWriter;
  manifest?: ViewManifest;
  document?: string;
  bases: Map<string, string>;
  budget: ReplayBudget;
  limited?: boolean;
}
function isActive(view: RecordingView) {
  return view.state === "starting" || view.state === "recording";
}

export class PageRecording implements PageViewLifecycle {
  private readonly stopping = new WeakMap<RecordingView, Promise<void>>();
  private readonly signedSnapshots = new SignedArtifactSnapshots();
  private readonly views = new Map<string, RecordingView>();
  private readonly steps = new Map<string, string>();
  private readonly pendingDiagnostics = new Set<Promise<void>>();
  private readonly diagnosticStates = new WeakMap<PageView["context"], Promise<boolean>>();
  private readonly privacy: ReplayPrivacy;
  private readonly assets: ReplayAssetCache;
  private readonly control = `__openQaReplay_${randomUUID().replaceAll("-", "")}`;
  private readonly binding = `__openQaReplaySink_${randomUUID().replaceAll("-", "")}`;
  private readonly timer: NodeJS.Timeout;
  private persistTimer?: NodeJS.Timeout;
  readonly drivers: Pick<StageDrivers, "recordStart" | "recordStop" | "flushArtifacts" | "setStep">;

  addRedactions(values: readonly string[]) {
    this.privacy.add(values);
  }

  constructor(
    private readonly dir: string,
    private readonly clock: Clock,
    secrets: readonly string[] = [],
    private readonly sensitiveSelectors: readonly string[] = []
  ) {
    this.privacy = new ReplayPrivacy(secrets);
    this.assets = new ReplayAssetCache(dir, this.privacy);
    this.timer = setInterval(
      () =>
        this.captureFailure(() => {
          for (const view of this.views.values()) view.writer?.flush();
          this.persist();
        }),
      10000
    );
    this.timer.unref();
    this.drivers = {
      setStep: async (request, context) => {
        context.signal.throwIfAborted();
        if (request.step === undefined) this.steps.delete(request.actor);
        else this.steps.set(request.actor, request.step);
        return { ...request };
      },
      recordStart: async (request, context) => {
        context.signal.throwIfAborted();
        const selected = this.select(request.views, false);
        if (selected.some(isActive))
          throw new StageError(409, "already_recording", "View is already recording");
        for (const view of selected) {
          view.entry.emit = context.emit;
          await this.start(view);
        }
        this.persist();
        return this.response(selected);
      },
      recordStop: async (request, context) => {
        const selected = this.select(request.views, true);
        if (selected.some((view) => view.state === "idle" && !view.limited))
          throw new StageError(409, "not_recording", "View is not recording");
        for (const view of selected) {
          view.entry.emit = context.emit;
          await this.stop(view);
        }
        await this.save();
        for (const view of selected) if (view.state === "interrupted") view.state = "idle";
        return this.response(selected);
      },
      flushArtifacts: async ({ destination }, context) => {
        if (destination.type === "directory" && [...this.views.values()].some(isActive))
          throw new StageError(409, "still_recording", "Stop recordings before flushing artifacts");
        if (destination.type === "signed-urls") {
          if (destination.snapshot || Object.keys(destination.urls).length) {
            return this.signedSnapshots.upload(
              destination.snapshot,
              destination.urls,
              context.signal
            );
          }
          await this.save();
          return this.signedSnapshots.prepare(this.dir);
        }
        await this.save();
        return { artifacts: await flushReplayArtifacts(this.dir, destination.path) };
      },
    };
  }
  async prepare(entry: PageView, storage?: Parameters<PageViewLifecycle["prepare"]>[1]) {
    this.privacy.add(
      [
        ...(storage?.cookies.flatMap((cookie) => browserStateSecrets(cookie.value)) ?? []),
        ...(storage?.origins.flatMap((origin) =>
          origin.localStorage.flatMap((item) => browserStateSecrets(item.value))
        ) ?? []),
      ],
      8
    );
    const previous = this.views.get(entry.info.view);
    const view: RecordingView = {
      bases: new Map(),
      budget: new ReplayBudget(),
      ...previous,
      entry,
      state: "idle",
    };
    this.views.set(entry.info.view, view);
    this.diagnostics(view);
    await entry.context.exposeBinding(this.binding, (source, raw: unknown) => {
      if (source.page !== entry.page || source.frame !== entry.page.mainFrame() || !isActive(view))
        return false;
      const size = Buffer.byteLength(JSON.stringify(raw) ?? "");
      const admission = view.budget.admit(
        size,
        (raw as { kind?: unknown } | null)?.kind === "begin",
        this.clock.now()
      );
      if (admission !== "accept") {
        if (admission === "stop") this.limit(view);
        else {
          this.missing(view, "resource-limit");
          this.schedulePersist();
        }
        return false;
      }
      const parsed = messageSchema.safeParse(raw);
      if (!parsed.success) {
        this.limit(view);
        return false;
      }
      const message = parsed.data;
      if (message.kind === "begin") {
        let document: string | false = false;
        this.captureFailure(() => {
          view.writer!.flush();
          const next = randomUUID();
          view.writer!.calibrate(next, message.browserTime, this.clock.now());
          view.document = next;
          view.bases.set(next, message.url ?? source.frame.url());
          view.manifest!.segments.push({
            document: next,
            ...(entry.info.isolation !== view.manifest!.isolation && {
              isolation: entry.info.isolation,
            }),
            firstSeq: view.writer!.seq + 1,
            lastSeq: view.writer!.seq,
            missing: [],
          });
          document = next;
          this.schedulePersist();
        });
        return document;
      }
      if (message.document !== view.document) {
        this.missing(view, "unflushed-tail", message.document);
        return false;
      }
      return this.captureFailure(() => {
        const events: RrwebEvent[] = [];
        for (const event of message.events) {
          const bytes = Buffer.byteLength(JSON.stringify(event));
          const maximum = event.type === 2 ? REPLAY_LIMITS.snapshotBytes : REPLAY_LIMITS.eventBytes;
          if (bytes > maximum) {
            this.missing(view, "resource-limit");
            continue;
          }
          if (!view.budget.event(bytes)) {
            this.limit(view);
            break;
          }
          events.push(rrwebEventSchema.parse(this.privacy.event(event)));
        }
        view.writer!.append(events, this.clock.now());
        const segment = view.manifest!.segments.at(-1)!;
        segment.lastSeq = view.writer!.seq;
        for (const event of events) this.coverage(view, event);
      });
    });
    await entry.context.addInitScript({
      content: recordingScript(this.binding, this.control, this.sensitiveSelectors),
    });
  }
  async closing(name: string) {
    const view = this.views.get(name);
    if (view && isActive(view)) await this.stop(view);
  }
  async close() {
    this.signedSnapshots.clear();
    clearInterval(this.timer);
    clearTimeout(this.persistTimer);
    for (const view of this.views.values()) if (isActive(view)) await this.stop(view);
    await this.save();
  }
  private select(names: RecordStartRequest["views"], stopping: boolean) {
    if (names === "all")
      return [...this.views.values()].filter((view) =>
        stopping ? isActive(view) : !view.entry.page.isClosed()
      );
    return [...new Set(names)].map((name) => {
      const view = this.views.get(name);
      if (!view || (!stopping && view.entry.page.isClosed()))
        throw new StageError(404, "unknown_view", "Recording view is not available");
      return view;
    });
  }
  private response(views: RecordingView[]) {
    return {
      format: "rrweb" as const,
      recordings: views.map((view) => ({ view: view.entry.info.view, index: view.writer!.path })),
    };
  }
  private async start(view: RecordingView) {
    if (view.limited) throw new StageError(409, "recording_limit", "Replay view budget exhausted");
    const state = await view.entry.context.storageState();
    this.privacy.add(
      [
        ...state.cookies.flatMap((cookie) => browserStateSecrets(cookie.value)),
        ...state.origins.flatMap((origin) =>
          origin.localStorage.flatMap((item) => browserStateSecrets(item.value))
        ),
      ],
      8
    );
    view.writer ??= new ReplayWriter(this.dir, view.entry.info.view);
    view.manifest ??= {
      view: view.entry.info.view,
      index: view.writer.path,
      isolation: view.entry.info.isolation,
      browser: `Chromium ${view.entry.browser.version()}`,
      viewport: view.entry.info.viewport!,
      ...(view.entry.info.browserSettings && {
        browserSettings: {
          ...view.entry.info.browserSettings,
          userAgent: this.privacy.text(view.entry.info.browserSettings.userAgent),
        },
      }),
      segments: [],
    };
    view.state = "starting";
    try {
      await this.bounded(
        view,
        view.entry.page.evaluate(async (control) => {
          const api = (window as unknown as Record<string, { start(): Promise<void> }>)[control];
          if (!api) throw new Error("Replay recorder unavailable");
          await api.start();
        }, this.control),
        false
      );
      if (view.entry.page.isClosed()) throw new Error("Page closed during recording start");
    } catch (cause) {
      view.state = "idle";
      this.missing(view, "unflushed-tail");
      this.warn(cause);
      view.writer.flush();
      this.persist();
      throw new StageError(500, "record_start_failed", "Could not start replay recorder", {
        cause,
      });
    }
    if (!view.limited) view.state = "recording";
    view.entry.emit({
      kind: "record_started",
      by: "conductor",
      view: view.entry.info.view,
      format: "rrweb",
      index: view.writer.path,
    });
  }
  private stop(view: RecordingView) {
    const pending = this.stopping.get(view);
    if (pending) return pending;
    const work = this.finishStop(view).finally(() => this.stopping.delete(view));
    this.stopping.set(view, work);
    return work;
  }
  private async finishStop(view: RecordingView) {
    if (!isActive(view)) return;
    try {
      await this.bounded(
        view,
        view.entry.page.evaluate(async (control) => {
          const api = (window as unknown as Record<string, { stop(): Promise<void> }>)[control];
          if (!api) throw new Error("Replay recorder unavailable");
          await api.stop();
        }, this.control)
      );
    } catch (cause) {
      this.warn(cause);
      this.missing(view, "unflushed-tail");
    }
    const started = view.state === "recording";
    view.state = "idle";
    await this.save();
    if (started) this.emitStopped(view);
  }
  private emitStopped(view: RecordingView) {
    view.entry.emit({
      kind: "record_stopped",
      by: "conductor",
      view: view.entry.info.view,
      format: "rrweb",
      index: view.writer!.path,
    });
  }
  private missing(
    view: RecordingView,
    kind: ViewManifest["segments"][number]["missing"][number],
    document = view.document
  ) {
    const segment = view.manifest?.segments.find((segment) => segment.document === document);
    if (segment && !segment.missing.includes(kind)) segment.missing.push(kind);
  }
  private async bounded<T>(
    view: RecordingView,
    operation: Promise<T>,
    closeView = true
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (closeView) void view.entry.close().catch((error: unknown) => this.warn(error));
            reject(new Error("Replay browser deadline exceeded"));
          }, 5000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private coverage(view: RecordingView, event: RrwebEvent) {
    const visit = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      const data = node as Record<string, unknown>;
      if (data.tagName === "canvas") this.missing(view, "canvas");
      if (data.tagName === "iframe") {
        const attributes = data.attributes as Record<string, unknown> | undefined;
        const src = attributes?.src ?? attributes?.rr_src;
        if (
          typeof src === "string" &&
          !src.startsWith("about:") &&
          !(attributes && "srcdoc" in attributes)
        ) {
          try {
            if (
              new URL(src, view.bases.get(view.document!)!).origin !==
              new URL(view.bases.get(view.document!)!).origin
            )
              this.missing(view, "cross-origin-iframe");
          } catch {
            this.missing(view, "cross-origin-iframe");
          }
        }
      }
      Object.values(data).forEach(visit);
    };
    visit(event.data);
  }
  private diagnostics(view: RecordingView) {
    const { page } = view.entry;
    const requests = new WeakMap<Request, { t: number; step?: string }>();
    const actor = view.entry.info.actor;
    const emit = (event: EventInput) =>
      this.captureFailure(() => {
        view.entry.emit(this.privacy.value({ actor, step: this.steps.get(actor), ...event }));
      });
    const base = { by: "system" as const, view: view.entry.info.view };
    page.on("request", (request) => {
      requests.set(request, { t: this.clock.now(), step: this.steps.get(actor) });
    });
    page.on("response", (response) => {
      const request = response.request();
      emit({
        ...base,
        kind: "network",
        step: requests.get(request)?.step,
        url: this.privacy.url(response.url()),
        method: request.method(),
        status: response.status(),
        ms: Math.max(0, this.clock.now() - (requests.get(request)?.t ?? this.clock.now())),
      });
      this.assets.capture(response);
    });
    page.on("requestfailed", (request) =>
      emit({
        ...base,
        kind: "network",
        step: requests.get(request)?.step,
        url: this.privacy.url(request.url()),
        method: request.method(),
        ms: Math.max(0, this.clock.now() - (requests.get(request)?.t ?? this.clock.now())),
        error: this.privacy.text(request.failure()?.errorText ?? "Request failed").slice(0, 4000),
      })
    );
    page.on("console", (message) =>
      this.diagnostic(view, {
        ...base,
        actor,
        step: this.steps.get(actor),
        kind: "console",
        level: message.type(),
        text: message.text(),
      })
    );
    page.on("pageerror", (error) =>
      this.diagnostic(view, {
        ...base,
        actor,
        step: this.steps.get(actor),
        kind: "page_error",
        message: error.message,
      })
    );
    page.on("crash", () => {
      this.missing(view, "page-crash");
      emit({ ...base, kind: "page_crash" });
    });
    page.on("close", () => {
      this.captureFailure(() => {
        if (isActive(view)) this.missing(view, "unflushed-tail");
        view.writer?.flush();
        this.persist();
      });
      if (view.state === "recording" && !this.stopping.has(view)) {
        // Keep the index available for a hook that explicitly stops this view.
        view.state = "interrupted";
        this.captureFailure(() => this.emitStopped(view));
      }
    });
  }
  private diagnostic(
    view: RecordingView,
    event: Extract<EventInput, { kind: "console" | "page_error" }>
  ) {
    const write = (ready: boolean) => {
      this.captureFailure(() => {
        const raw = event.kind === "console" ? event.text : event.message;
        // Never truncate a secret before redaction, or retain arbitrarily large messages
        // while waiting for the browser's current storage state.
        const safe =
          ready && raw.length <= 16000
            ? (redactExpectEvidence(this.privacy.text(raw), []) as string)
            : "Diagnostic content omitted: browser state unavailable or message too long";
        view.entry.emit(
          event.kind === "console" ? { ...event, text: safe } : { ...event, message: safe }
        );
      });
    };
    if (
      this.pendingDiagnostics.size >= 64 ||
      (event.kind === "console" ? event.text : event.message).length > 16000
    ) {
      write(false);
      return;
    }
    let state = this.diagnosticStates.get(view.entry.context);
    if (!state) {
      state = view.entry.context
        .storageState()
        .then((storage) => {
          this.privacy.add(
            [
              ...storage.cookies.flatMap((cookie) => browserStateSecrets(cookie.value)),
              ...storage.origins.flatMap((origin) =>
                origin.localStorage.flatMap((item) => browserStateSecrets(item.value))
              ),
            ],
            8
          );
          return true;
        })
        .catch((error: unknown) => {
          this.warn(error);
          return false;
        });
      this.diagnosticStates.set(view.entry.context, state);
      void state.finally(() => this.diagnosticStates.delete(view.entry.context));
    }
    const pending = this.bounded(view, state, false)
      .then(write)
      .catch((error: unknown) => {
        this.warn(error);
        write(false);
      })
      .finally(() => this.pendingDiagnostics.delete(pending));
    this.pendingDiagnostics.add(pending);
  }
  private captureFailure(operation: () => void) {
    try {
      operation();
      return true;
    } catch (error) {
      this.warn(error);
      for (const view of this.views.values())
        if (isActive(view)) this.missing(view, "recording-failed");
      return false;
    }
  }
  private async save() {
    try {
      await Promise.all([...this.pendingDiagnostics]);
      for (const view of this.views.values()) view.writer?.flush();
      await this.assets.flush();
      this.persist();
    } catch (cause) {
      this.warn(cause);
      throw new StageError(500, "recording_failed", "Could not save replay files", { cause });
    }
  }
  private warn(error: unknown) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const suffix =
      typeof code === "string" && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? ` (${code})` : "";
    this.assets.warnings.add(this.privacy.text(`Replay recording error${suffix}`));
    const detail = error instanceof Error ? (error.stack ?? error.message) : "Unknown replay error";
    console.error("Replay recording error:", this.privacy.text(detail));
  }
  private limit(view: RecordingView) {
    if (view.limited) return;
    view.limited = true;
    view.state = "idle";
    this.missing(view, "resource-limit");
    this.assets.warnings.add(`Replay limit reached for ${view.entry.info.view}`);
    this.captureFailure(() => {
      view.writer?.flush();
      view.entry.emit({
        kind: "console",
        by: "system",
        view: view.entry.info.view,
        actor: view.entry.info.actor,
        step: this.steps.get(view.entry.info.actor),
        level: "warning",
        text: "Replay resource limit reached; recording stopped",
      });
    });
    this.schedulePersist();
  }
  private schedulePersist() {
    this.persistTimer ??= setTimeout(() => {
      this.persistTimer = undefined;
      this.captureFailure(() => this.persist());
    }, 250);
    this.persistTimer.unref();
  }
  private persist() {
    const manifest: ReplayManifest = {
      schemaVersion: 2,
      format: "rrweb",
      recorder: { name: "@rrweb/record", version: recorderVersion() },
      player: { name: "@rrweb/replay", version: recorderVersion() },
      assets: "assets/index.json",
      views: [...this.views.values()].flatMap((view) => (view.manifest ? [view.manifest] : [])),
      warnings: this.assets.warnings.values(),
    };
    writeAtomic(
      join(this.dir, "manifest.json"),
      JSON.stringify(replayManifestSchema.parse(manifest))
    );
  }
}
