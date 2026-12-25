// JIT consumers need the CSS declaration even when they do not include this package's tsconfig.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./style.d.ts" />
import type { Replayer } from "@rrweb/replay";
import { createReplayer } from "./replayer";
import "@rrweb/replay/dist/style.css";
import "./cursor.css";
import { replayWindow, nativePointer, checkpointTimes, focusAt, type ReplayView } from "./index";
import { actionMoment, type ReplayAction, type ReplayPoint } from "./actions";
import { cameraAt, cameraShots, shotAt, type Box, type CameraShot } from "./camera";
import { cursorEffects, cursorPosition, cursorTrack, EFFECT_MS, type TrackPoint } from "./cursor";
import { OVERLAY_DEFAULTS, paintOverlay, type OverlayFrame, type OverlayOptions } from "./overlay";

const FOCUS_KINDS = new Set(["click", "dblclick", "drag", "type", "press", "select"]);
const KEYBOARD_KINDS = new Set(["type", "press", "select"]);
const INTERACTIVE =
  "a,button,input,select,textarea,summary,label,img,svg,[role],[tabindex],[contenteditable],[onclick]";
// Labels appear just before an action and stay as long as its click ring.
const LABEL_LEAD_MS = 150;

/** Recorded views carry actions; older bundles only carry semantic cursor points. */
function viewActions(view: ReplayView): ReplayAction[] {
  if (view.actions) return [...view.actions].sort((a, b) => a.start - b.start);
  return (view.timeline?.cursors ?? []).map((p, i) => ({
    seq: -(i + 1),
    view: view.index.view,
    step: null,
    actor: null,
    start: p.t,
    end: p.t,
    tool: p.click ? "web_click" : "web_point",
    kind: p.click ? ("click" as const) : ("other" as const),
    label: p.click ? "Click" : "",
    point: { x: p.x, y: p.y },
    to: null,
    role: null,
    name: null,
    ok: true,
    before: false,
    after: false,
    changed: null,
  }));
}

function setViewportSize(frame: HTMLElement, width: number, height: number) {
  if (!(width > 0 && height > 0 && width <= 32768 && height <= 32768)) return false;
  frame.style.width = width + "px";
  frame.style.height = height + "px";
  return true;
}

export class ViewPlayer {
  private player?: Replayer;
  private speed = 1;
  private resize?: ResizeObserver;
  private seekTime = 0;
  private sizes: { t: number; width: number; height: number }[] = [];
  private frameSize = new MutationObserver(() => this.fit());
  private reportedSize = "";
  private firstTime = 0;
  private lastTime = 0;
  private continuous = false;
  private closed = false;
  private animation = 0;
  private cursorTime = 0;
  private readonly checkpoints: number[];
  private cursorAtWallTime = 0;
  private overlay?: HTMLElement;
  private readonly actions: ReplayAction[];
  private readonly track: ReturnType<typeof cursorTrack>;
  private readonly focus: { t: number; id: number | null }[];
  private readonly shots: CameraShot[];
  private scrollListeners?: AbortController;
  private readonly targets = new Map<
    ReplayAction,
    { element: Element | null; box: Box | null; recorded: boolean }
  >();
  private options: OverlayOptions;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  constructor(
    private readonly root: HTMLElement,
    private readonly view: ReplayView,
    private readonly onViewport?: (width: number, height: number) => void,
    private readonly onOverlay?: (frame: OverlayFrame) => void,
    previousCursor?: TrackPoint,
    options?: Partial<OverlayOptions>,
    private readonly surface: "iframe" | "shadow" = "iframe"
  ) {
    // The offline report draws inside the scaled wrapper and has no camera.
    this.options = { ...OVERLAY_DEFAULTS, ...(onOverlay ? {} : { camera: false }), ...options };
    this.actions = viewActions(view);
    this.shots = cameraShots(this.actions);
    const native = nativePointer(view);
    this.focus = native.focus;
    // The previous window's cursor only seeds a window with no pointer data of its own yet.
    const seed =
      previousCursor && !native.points.some((p) => p.t <= previousCursor.t) ? [previousCursor] : [];
    this.track = cursorTrack([...seed, ...native.points], this.actions, native.presses);
    this.checkpoints = onViewport ? checkpointTimes(view) : [];
    if (!onViewport) {
      this.resize = new ResizeObserver(() => this.fit());
      this.resize.observe(root);
    }
  }
  seek(t: number, playing = false) {
    this.scrollListeners?.abort();
    this.targets.clear();
    cancelAnimationFrame(this.animation);
    clearTimeout(this.refreshTimer);
    this.frameSize.disconnect();
    this.resize?.observe(this.root);
    const timeline = this.view.timeline;
    if (timeline && t < timeline.openedAt) {
      this.player?.destroy();
      this.player = undefined;
      this.root.textContent = "Not opened yet";
      return;
    }
    this.closed = timeline?.closedAt != null && t >= timeline.closedAt;
    if (this.closed) {
      t = timeline!.closedAt!;
      playing = false;
    }
    this.player?.destroy();
    this.player = undefined;
    this.root.replaceChildren();
    this.overlay = undefined;
    const events = replayWindow(this.view, t, playing, !!this.onViewport);
    if (events.length < 2) {
      this.root.textContent = "Waiting for recording";
      return;
    }
    // The boundary is validated on ingestion; rrweb's union is narrower than its JSON wire type.
    const recordingEvents = events as ConstructorParameters<typeof Replayer>[0];
    this.player = createReplayer(this.surface, recordingEvents, {
      root: this.root,
      useVirtualDom: false,
      showWarning: false,
      showDebug: false,
      UNSAFE_replayCanvas: false,
      mouseTail: false,
      skipInactive: false,
      loadTimeout: 0,
      speed: this.speed,
    });
    const offset = Math.max(0, t - events[0].timestamp) + 0.01;
    // rrweb posts the first meta size again after construction, even after a synchronous seek.
    // Recover the viewport at the replay clock so that delayed bootstrap cannot undo a resize.
    this.seekTime = t;
    this.sizes = events.flatMap(({ data, type, timestamp }) => {
      if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        !(type === 4 || (type === 3 && data.source === 4)) ||
        typeof data.width !== "number" ||
        typeof data.height !== "number"
      )
        return [];
      return [{ t: timestamp, width: data.width, height: data.height }];
    });
    this.firstTime = events[0].timestamp;
    this.lastTime = events[events.length - 1].timestamp;
    this.continuous = playing;
    // rrweb sets iframe dimension attributes on resize. The shadow host is
    // a div, so give it a scrollport before rrweb restores the scroll offsets.
    const frame = this.player.iframe;
    const sizeDuringSeek = () =>
      setViewportSize(
        frame,
        Number(frame.getAttribute("width")),
        Number(frame.getAttribute("height"))
      );
    if (frame.hasAttribute("data-rrweb-surface")) this.player.on("resize", sizeDuringSeek);
    try {
      if (playing) this.player.play(offset);
      else this.player.pause(offset);
    } finally {
      this.player.off("resize", sizeDuringSeek);
    }
    const surface = this.root.querySelector("iframe, [data-rrweb-surface]");
    if (surface) {
      this.frameSize.observe(surface, { attributes: true, attributeFilter: ["width", "height"] });
      // A camera shot can cache a viewport hit before rrweb scrolls to the click.
      // Element scrolls don't bubble or cross the replay shadow boundary.
      const watchScroll = () => {
        this.scrollListeners?.abort();
        this.targets.clear();
        this.scrollListeners = new AbortController();
        const listener = { capture: true, signal: this.scrollListeners.signal };
        const invalidate = () => this.refresh("scroll");
        if (surface.shadowRoot) surface.addEventListener("scroll", invalidate, listener);
        this.scope()?.addEventListener("scroll", invalidate, listener);
      };
      watchScroll();
      // document.open() removes listeners from the offline iframe document.
      this.player.on("fullsnapshot-rebuilded", watchScroll);
    }
    this.fit();
    if (!playing && surface) {
      // Snapshots carry DOM state but no CSS animation clocks. Reveal finite entrances on a seek.
      // Keep looping indicators and exit animations at rrweb's paused position.
      this.animation = requestAnimationFrame(() => {
        const html = (surface as HTMLIFrameElement).contentDocument?.documentElement;
        for (const animation of html?.getAnimations({ subtree: true }) ?? []) {
          const effect = animation.effect as KeyframeEffect | null;
          if (!effect || !Number.isFinite(effect.getComputedTiming().endTime)) continue;
          const frames = effect.getKeyframes();
          const first = frames[0]?.opacity;
          const last = frames.at(-1)?.opacity;
          if (
            first !== undefined &&
            Number(first) <= 0.01 &&
            (last === undefined || Number(last) > 0.01)
          )
            animation.finish();
        }
      });
    }
    const wrapper = this.root.querySelector<HTMLElement>(".replayer-wrapper");
    if (wrapper) {
      for (const mouse of wrapper.querySelectorAll<HTMLElement>(".replayer-mouse"))
        mouse.style.visibility = "hidden";
      if (!this.onOverlay) {
        this.overlay = document.createElement("div");
        this.overlay.setAttribute("aria-hidden", "true");
        wrapper.append(this.overlay);
      }
      this.updateCursorTime(t);
      this.draw(t);
      // Embedded stylesheets can still move elements after the first paused frame.
      if (!playing) this.refreshTimer = setTimeout(() => this.refresh(), 450);
      if (playing) {
        const draw = () => {
          if (!this.player) return;
          this.draw(this.cursorTime + (performance.now() - this.cursorAtWallTime) * this.speed);
          this.animation = requestAnimationFrame(draw);
        };
        this.animation = requestAnimationFrame(draw);
      }
    }
    if (this.closed) {
      const label = document.createElement("p");
      label.textContent = "View ended";
      label.style.cssText =
        "position:absolute;bottom:0;left:0;margin:0;padding:4px 8px;background:Canvas;color:CanvasText";
      this.root.style.position = "relative";
      this.root.append(label);
    }
  }
  checkpointAt(t: number) {
    const opened = this.view.timeline?.openedAt ?? 0;
    const closed = this.view.timeline?.closedAt;
    if (t < opened) return -1;
    if (closed != null && t >= closed) return closed;
    return this.checkpoints.findLast((time) => time <= t) ?? -1;
  }
  advance(t: number) {
    if (this.view.timeline?.closedAt != null && t >= this.view.timeline.closedAt) {
      if (!this.closed) this.seek(this.view.timeline.closedAt, false);
      return;
    }
    if (!this.player || !this.continuous) {
      this.seek(t, true);
      return;
    }
    this.updateCursorTime(t);
    // When rrweb finishes a chunk its clock stops. The run clock can continue quietly.
    const target = Math.min(t, this.lastTime);
    const rendered = Math.min(this.firstTime + this.player.getCurrentTime(), this.lastTime);
    // Compressed idle time plays fast; allow the clock the drift of one parent tick.
    const tolerance = Math.max(100, 150 * this.speed);
    if (Math.abs(rendered - target) > tolerance)
      this.player.play(Math.max(0, target - this.firstTime));
  }
  /** Cursor position at t, to continue the motion in the next checkpoint's player. */
  cursorBefore(t: number): TrackPoint | undefined {
    const point = cursorPosition(this.track.points, t);
    return point ? { t, ...point, source: "action" } : undefined;
  }
  setOptions(options: Partial<OverlayOptions>) {
    this.options = { ...this.options, ...options };
    this.refresh();
  }
  /** Draws the paused frame again, e.g. after stylesheets moved the page. */
  refresh(reason: "layout" | "scroll" = "layout") {
    const t = this.continuous
      ? this.cursorTime + (performance.now() - this.cursorAtWallTime) * this.speed
      : this.cursorTime;
    for (const [action, target] of this.targets) {
      const press = this.track.actionPresses.get(action.seq);
      const beforePress = t < (press?.t ?? actionMoment(action));
      if (reason === "scroll" ? beforePress || !target.box : !target.recorded) {
        // Once removed after the click, only the historical rectangle is useful.
        if (!beforePress && target.box && !target.element?.isConnected) target.element = null;
        else this.targets.delete(action);
      }
    }
    if (this.player && !this.continuous) this.draw(this.cursorTime);
  }
  private updateCursorTime(t: number) {
    this.cursorTime = t;
    this.cursorAtWallTime = performance.now();
  }
  private viewportTransform() {
    const surface = this.root.querySelector<HTMLElement>("[data-rrweb-surface]");
    if (!surface) return { x: 0, y: 0, scale: 1 };
    const origin = surface.getBoundingClientRect();
    return {
      x: origin.x,
      y: origin.y,
      scale: surface.offsetWidth > 0 ? origin.width / surface.offsetWidth : 1,
    };
  }
  /** Maps a recorded element's current client rect into recorded viewport pixels. */
  private viewportRect(element: Element, transform = this.viewportTransform()): Box | null {
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0 && transform.scale > 0)) return null;
    return {
      x: (rect.x - transform.x) / transform.scale,
      y: (rect.y - transform.y) / transform.scale,
      width: rect.width / transform.scale,
      height: rect.height / transform.scale,
    };
  }
  private scope(): ParentNode | null {
    const surface = this.root.querySelector<HTMLElement>("[data-rrweb-surface]");
    if (surface?.shadowRoot) return surface.shadowRoot;
    try {
      return this.root.querySelector("iframe")?.contentDocument ?? null;
    } catch {
      return null;
    }
  }
  private maxTargetArea() {
    const { width, height } = this.currentSize();
    return 0.4 * width * height;
  }
  /** The smallest interactive recorded element under an action point. */
  private targetElement(point: ReplayPoint): Element | null {
    const maxArea = this.maxTargetArea();
    const scope = this.scope();
    if (!scope) return null;
    let best: Element | null = null;
    let area = Infinity;
    const transform = this.viewportTransform();
    const elements = scope.querySelectorAll(INTERACTIVE);
    for (let i = 0; i < elements.length && i < 5000; i++) {
      const box = this.viewportRect(elements[i], transform);
      if (
        !box ||
        point.x < box.x - 2 ||
        point.y < box.y - 2 ||
        point.x > box.x + box.width + 2 ||
        point.y > box.y + box.height + 2 ||
        box.width * box.height > maxArea
      )
        continue;
      if (box.width * box.height < area) {
        best = elements[i];
        area = box.width * box.height;
      }
    }
    return best;
  }
  private boxFor(action: ReplayAction, t: number) {
    const press = this.track.actionPresses.get(action.seq);
    const node =
      press?.nodeId === undefined ? null : this.player?.getMirror().getNode(press.nodeId);
    let recorded = node?.nodeType === 1 ? (node as Element) : node?.parentElement;
    const moment = press?.t ?? actionMoment(action);
    let target = this.targets.get(action);
    if (recorded?.isConnected) {
      const transform = this.viewportTransform();
      // A label forwards the click to its control, sometimes several ms later.
      // Resolve the visible label at the recorded point in either replay surface.
      if (press && "labels" in recorded) {
        for (const label of (recorded as HTMLInputElement).labels ?? []) {
          const box = this.viewportRect(label, transform);
          if (
            box &&
            press.x >= box.x &&
            press.x <= box.x + box.width &&
            press.y >= box.y &&
            press.y <= box.y + box.height
          ) {
            recorded = label;
            break;
          }
        }
      }
      const interactive = recorded.closest(INTERACTIVE);
      const maxArea = this.maxTargetArea();
      const candidates =
        interactive && interactive !== recorded ? [interactive, recorded] : [recorded];
      for (const element of candidates) {
        const box = this.viewportRect(element, transform);
        if (!box && element === recorded) return null;
        if (box && box.width * box.height <= maxArea) {
          this.targets.set(action, { element, box, recorded: true });
          return box;
        }
      }
      if (target?.recorded) target = undefined;
    }
    if (!target || (target.element && !target.element.isConnected && t < moment)) {
      const element = this.targetElement(press ?? action.point!);
      if (!element && !target && !this.scope()?.querySelector("body *")) return null;
      if (element || !target) target = { element, box: null, recorded: false };
    }
    this.targets.set(action, target);
    if (target.element?.isConnected) {
      const box = this.viewportRect(target.element);
      if (box) target.box = box;
      return box;
    }
    // A click can synchronously remove its own target. Finish the existing
    // highlight at the last measured box instead of selecting its replacement.
    return t >= moment && t < Math.max(action.end, moment) + EFFECT_MS ? target.box : null;
  }
  /** The replayed element that has keyboard focus at t. */
  private focusedElement(t: number): Element | null {
    const id = focusAt(this.focus, t);
    const node = id === null || !this.player ? null : this.player.getMirror().getNode(id);
    return node && node.nodeType === 1 ? (node as Element) : null;
  }
  private focusBox(t: number): Box | null {
    const element = this.focusedElement(t);
    return element ? this.viewportRect(element) : null;
  }
  private currentSize() {
    return this.sizes.findLast((s) => s.t <= this.cursorTime) ?? this.view.viewport;
  }
  /** The latest action whose label is still on screen at t; actions are sorted by start. */
  private activeAction(t: number) {
    let lo = 0,
      hi = this.actions.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.actions[mid].start - LABEL_LEAD_MS <= t) lo = mid + 1;
      else hi = mid;
    }
    // Labels last EFFECT_MS past the end, so only recent actions can still be showing.
    for (let i = lo - 1; i >= 0 && i >= lo - 64; i--) {
      const action = this.actions[i];
      if (t < Math.max(action.end, actionMoment(action)) + EFFECT_MS) return action;
    }
    return undefined;
  }
  frameAt(t: number): OverlayFrame {
    const viewport = this.currentSize();
    const cursor = cursorPosition(this.track.points, t);
    const effects = this.options.effects
      ? cursorEffects(this.track, t)
      : { ripples: [], drags: [], pressed: false };
    // Labels come from the server as they are: it alone decides whether typed text is shown.
    const active = this.options.effects ? this.activeAction(t) : undefined;
    let label: OverlayFrame["label"] = null;
    let highlight: OverlayFrame["highlight"] = null;
    if (active?.label) {
      if (active.point && cursor) label = { text: active.label, ...cursor, anchor: "cursor" };
      else {
        const focus = KEYBOARD_KINDS.has(active.kind) ? this.focusBox(t) : null;
        label = focus
          ? { text: active.label, x: focus.x, y: focus.y + focus.height, anchor: "focus" }
          : cursor && !KEYBOARD_KINDS.has(active.kind)
            ? { text: active.label, ...cursor, anchor: "cursor" }
            : { text: active.label, x: 0, y: viewport.height, anchor: "corner" };
      }
    }
    if (active?.point && FOCUS_KINDS.has(active.kind)) {
      const box = this.boxFor(active, t);
      const caption =
        active.role && active.name
          ? `${active.role} “${active.name}”`
          : (active.name ?? active.role ?? null);
      if (box) highlight = { ...box, caption };
    }
    let camera = { scale: 1, x: viewport.width / 2, y: viewport.height / 2 };
    if (this.options.camera) {
      // Only the shot on screen needs element boxes; shots were grouped once.
      const boxes = new Map<number, Box>();
      for (const action of shotAt(this.shots, t)?.actions ?? []) {
        const box = this.boxFor(action as ReplayAction, t);
        if (box) boxes.set(action.seq, box);
      }
      camera = cameraAt({ shots: this.shots }, t, viewport, boxes);
    }
    return {
      cursor,
      pressed: effects.pressed,
      ripples: effects.ripples,
      drags: effects.drags,
      label,
      highlight,
      camera,
    };
  }
  private draw(t: number) {
    const frame = this.frameAt(t);
    this.onOverlay?.(frame);
    if (!this.overlay) return;
    const wrapper = this.overlay.parentElement;
    const scale = Number(wrapper?.style.getPropertyValue("--replay-display-scale")) || 1;
    paintOverlay(this.overlay, frame, scale);
  }
  setSpeed(speed: number) {
    this.speed = speed;
    this.player?.setConfig({ speed });
  }
  private fit() {
    const wrapper = this.root.querySelector<HTMLElement>(".replayer-wrapper");
    const frame = this.root.querySelector<HTMLIFrameElement>("iframe, [data-rrweb-surface]");
    if (!wrapper || !frame) return;
    const time =
      this.continuous && this.player
        ? Math.max(this.seekTime, this.firstTime + this.player.getCurrentTime())
        : this.seekTime;
    const { width, height } = this.sizes.findLast((s) => s.t <= time) ?? this.view.viewport;
    if (!setViewportSize(frame, width, height)) return;
    const size = width + "x" + height;
    if (this.reportedSize !== size) {
      this.reportedSize = size;
      this.onViewport?.(width, height);
    }
    wrapper.style.width = width + "px";
    wrapper.style.height = height + "px";
    const scale = this.onViewport ? 1 : Math.min(1, this.root.clientWidth / width);
    if (!this.onViewport && scale > 0)
      wrapper.style.setProperty("--replay-display-scale", String(scale));
    wrapper.style.transformOrigin = "top left";
    wrapper.style.transform = `scale(${scale})`;
    this.root.style.height = `${height * scale}px`;
  }
  destroy() {
    this.scrollListeners?.abort();
    cancelAnimationFrame(this.animation);
    clearTimeout(this.refreshTimer);
    try {
      this.player?.destroy();
    } finally {
      this.player = undefined;
      this.resize?.disconnect();
      this.frameSize.disconnect();
    }
  }
}
