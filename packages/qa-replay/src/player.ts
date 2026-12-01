// JIT consumers need the CSS declaration even when they do not include this package's tsconfig.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./style.d.ts" />
import { Replayer } from "@rrweb/replay";
import "@rrweb/replay/dist/style.css";
import "./cursor.css";
import { replayWindow, runTime, cursorAt, type CursorPoint, type ReplayView } from "./index";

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
  private readonly points: CursorPoint[];
  private animation = 0;
  private cursor?: HTMLElement;
  constructor(
    private readonly root: HTMLElement,
    private readonly view: ReplayView,
    private readonly onViewport?: (width: number, height: number) => void
  ) {
    const native = Object.values(view.blocks)
      .flat()
      .flatMap((row): CursorPoint[] => {
        const d = row.event.data;
        if (row.event.type !== 3 || !d || typeof d !== "object" || Array.isArray(d)) return [];
        if (d.source === 1 && Array.isArray(d.positions))
          return d.positions.flatMap((p) =>
            p &&
            typeof p === "object" &&
            !Array.isArray(p) &&
            typeof p.x === "number" &&
            typeof p.y === "number" &&
            typeof p.timeOffset === "number"
              ? [{ t: runTime(view, row) + p.timeOffset, x: p.x, y: p.y, click: false }]
              : []
          );
        if (d.source === 2 && typeof d.x === "number" && typeof d.y === "number")
          return [{ t: runTime(view, row), x: d.x, y: d.y, click: d.type === 2 }];
        return [];
      })
      .sort((a, b) => a.t - b.t);
    this.points = [
      ...native,
      ...(view.timeline?.cursors ?? []).filter(
        (p, i, points) => !native.some((n) => n.t >= (points[i - 1]?.t ?? p.t - 250) && n.t <= p.t)
      ),
    ].sort((a, b) => a.t - b.t);
    if (!onViewport) {
      this.resize = new ResizeObserver(() => this.fit());
      this.resize.observe(root);
    }
  }
  seek(t: number, playing = false) {
    cancelAnimationFrame(this.animation);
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
    this.cursor = undefined;
    const events = replayWindow(this.view, t, playing);
    if (events.length < 2) {
      this.root.textContent = "Waiting for recording";
      return;
    }
    // The boundary is validated on ingestion; rrweb's union is narrower than its JSON wire type.
    this.player = new Replayer(events as ConstructorParameters<typeof Replayer>[0], {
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
    if (playing) this.player.play(offset);
    else this.player.pause(offset);
    const surface = this.root.querySelector("iframe, [data-rrweb-surface]");
    if (surface)
      this.frameSize.observe(surface, { attributes: true, attributeFilter: ["width", "height"] });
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
      this.cursor = document.createElement("div");
      this.cursor.className = "open-qa-cursor";
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 32 32");
      const arrow = document.createElementNS(svg.namespaceURI, "path");
      arrow.setAttribute("d", "M2 2L25 18L15 19L19 28L14 30L10 21L4 27Z");
      arrow.setAttribute("fill", "currentColor");
      arrow.setAttribute("stroke", "#202124");
      arrow.setAttribute("stroke-width", "2");
      arrow.setAttribute("stroke-linejoin", "round");
      svg.append(arrow);
      this.cursor.append(svg);
      this.cursor.setAttribute("aria-hidden", "true");
      wrapper.append(this.cursor);
      this.drawCursor(t);
      if (playing && this.points.length) {
        const draw = () => {
          if (!this.player) return;
          this.drawCursor(this.firstTime + this.player.getCurrentTime());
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
  advance(t: number) {
    if (this.view.timeline?.closedAt != null && t >= this.view.timeline.closedAt) {
      if (!this.closed) this.seek(this.view.timeline.closedAt, false);
      return;
    }
    if (!this.player || !this.continuous) {
      this.seek(t, true);
      return;
    }
    // When rrweb finishes a chunk its clock stops. The run clock can continue quietly.
    const target = Math.min(t, this.lastTime);
    const rendered = Math.min(this.firstTime + this.player.getCurrentTime(), this.lastTime);
    if (Math.abs(rendered - target) > 100) this.player.play(Math.max(0, target - this.firstTime));
  }
  private drawCursor(t: number) {
    if (!this.cursor) return;
    const point = cursorAt(this.points, t);
    this.cursor.hidden = !point;
    if (point) {
      this.cursor.style.left = `${point.x}px`;
      this.cursor.style.top = `${point.y}px`;
      this.cursor.dataset.click = String(point.click);
    }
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
    if (!(width > 0 && height > 0 && width <= 32768 && height <= 32768)) return;
    frame.style.width = width + "px";
    frame.style.height = height + "px";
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
    cancelAnimationFrame(this.animation);
    try {
      this.player?.destroy();
    } finally {
      this.player = undefined;
      this.resize?.disconnect();
      this.frameSize.disconnect();
    }
  }
}
