"use client";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Maximize, Minimize, Pause, Play, Settings2 } from "lucide-react";
import { Popover } from "radix-ui";
import type { PlaybackTimeline } from "@corvo/qa-replay";
import { timeLabel } from "./run-time";
import {
  chapters,
  groupMarkers,
  snapTarget,
  stepsAt,
  stepTicks,
  type RunMarker,
} from "./run-markers";
import type { RunDetail } from "./run-types";
import styles from "./player-surface.module.css";

export const PLAYBACK_SPEEDS = [0.5, 1, 2, 4] as const;
export type PlaybackPrefs = {
  /** Play idle time (the agent thinking, nothing happening) in one second. */
  compress: boolean;
  /** Zoom in on each action's target. */
  camera: boolean;
  /** Click rings, drag paths, action labels and target highlight. */
  effects: boolean;
  /** Bring the view with the latest action to the front. */
  follow: boolean;
};

interface Props {
  children: ReactNode;
  options: ReactNode;
  caption: ReactNode;
  live: boolean;
  playing: boolean;
  fullscreen: boolean;
  fullscreenButton: RefObject<HTMLButtonElement | null>;
  onFullscreen: () => void;
  speed: number;
  onSpeed: (speed: number) => void;
  toggle: () => void;
  /** Seeks to run time; `step` names a chapter the user picked. */
  seek: (t: number, step?: string) => void;
  /** Moves the playhead by display milliseconds. */
  skip: (direction: -1 | 1) => void;
  time: number;
  /** Current display time while playing. */
  nowDisplay: () => number;
  timeline: PlaybackTimeline;
  data: RunDetail;
  interval?: RunDetail["recordings"][number]["interval"];
  missing?: RunDetail["recordings"][number]["missing"];
  prefs: PlaybackPrefs;
  onPrefs: (prefs: PlaybackPrefs) => void;
  multiView: boolean;
}

type Hover = {
  /** Display time under the pointer. */
  display: number;
  lines: string[];
  /** Where a click should land: a chapter start or a problem marker. */
  snap?: { t: number; step?: string };
};

const markerTitle = (items: RunMarker[]) =>
  items
    .slice(0, 4)
    .map((m) => m.label)
    .concat(items.length > 4 ? [`${items.length - 4} more problems`] : [])
    .join("\n");

export function PlayerSurface({
  children,
  options,
  caption,
  live,
  playing,
  fullscreen,
  fullscreenButton,
  onFullscreen,
  speed,
  onSpeed,
  toggle,
  seek,
  skip,
  time,
  nowDisplay,
  timeline,
  data,
  interval,
  missing = [],
  prefs,
  onPrefs,
  multiView,
}: Props) {
  const [preview, setPreview] = useState<number | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const rail = useRef<HTMLDivElement>(null);
  const scrubbing = preview !== null;
  const duration = timeline.duration;
  const ownClock = data.clock.basis === "recording";
  useEffect(() => {
    const node = rail.current;
    if (!node || !playing || scrubbing || !duration) return;
    let frame: number;
    const paint = () => {
      node.style.setProperty("--playhead", (100 * nowDisplay()) / duration + "%");
      frame = requestAnimationFrame(paint);
    };
    paint();
    return () => {
      cancelAnimationFrame(frame);
      node.style.removeProperty("--playhead");
    };
  }, [playing, scrubbing, duration, nowDisplay]);
  const percent = (display: number) =>
    Math.min(100, Math.max(0, (100 * display) / (duration || 1)));
  const at = (t: number) => percent(timeline.toDisplay(t));
  const css = (n: number) => n + "%";
  const value = preview ?? timeline.toDisplay(time);
  const playhead = `var(--playhead, ${css(percent(value))})`;
  // Positions depend only on the run and the timeline, not on the playing clock.
  const { markers, steps, ticks } = useMemo(() => {
    const position = (t: number) =>
      Math.min(100, Math.max(0, (100 * timeline.toDisplay(t)) / (timeline.duration || 1)));
    // Steps are in run time, which has no place on an unaligned recording's bar.
    const steps = ownClock ? [] : chapters(data.steps, timeline.runDuration, position);
    return {
      markers: groupMarkers(data.markers ?? [], position),
      steps,
      ticks: stepTicks(steps),
    };
  }, [data.markers, data.steps, ownClock, timeline]);
  const idle = timeline.segments.length > 1 ? timeline.segments.filter((s) => s.idle) : [];
  // With compression off, idle ranges are still marked, at their real length.
  const thinking = prefs.compress
    ? idle.map((s) => ({ start: s.start, end: s.end }))
    : (data.inactivity ?? []).filter((r) => r.end - r.start > 1000);
  const tip = preview ?? hover?.display;
  const tipLines = preview !== null ? [] : (hover?.lines ?? []);
  const legend = [
    thinking.length > 0 && {
      key: "thinking",
      label: prefs.compress ? "Thinking (shortened)" : "Thinking",
    },
    missing.length > 0 && { key: "missing", label: "Not recorded" },
    markers.some((g) => g.items.some((m) => m.kind !== "inconclusive")) && {
      key: "error",
      label: "Problem",
    },
    markers.some((g) => g.items.some((m) => m.kind === "inconclusive")) && {
      key: "warning",
      label: "Inconclusive review",
    },
    steps.length > 0 && { key: "step", label: "Step start" },
    steps.some((s) => s.ended) && { key: "step-end", label: "Step end" },
    interval &&
      (interval.openedAt > 0 || interval.closedAt !== null) && {
        key: "outside",
        label: "View not open",
      },
  ].filter((item): item is { key: string; label: string } => !!item);

  function describe(display: number, width: number): Hover {
    const t = timeline.toRun(display);
    const lines: string[] = [];
    const near = (6 * duration) / width;
    const snap = snapTarget(ticks, markers, timeline.toDisplay, display, near);
    for (const step of stepsAt(steps, t).slice(-2)) lines.push(`${step.index + 1}. ${step.name}`);
    const group = markers.find((g) => Math.abs(timeline.toDisplay(g.t) - display) <= near);
    if (group) lines.push(...markerTitle(group.items).split("\n"));
    const gap = thinking.find((r) => r.start <= t && t < r.end);
    if (gap)
      lines.push(
        prefs.compress
          ? `Thinking, ${timeLabel(gap.end - gap.start)} shown in 1 second`
          : "Thinking"
      );
    const hole = missing.find((r) => r.start <= t && t < r.end);
    if (hole) lines.push(hole.label);
    return { display, lines, snap };
  }
  function describeAt(element: HTMLElement, clientX: number) {
    const rect = element.getBoundingClientRect();
    const display = Math.round(
      duration * Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    );
    return describe(display, rect.width);
  }

  return (
    <div ref={setSurface} className={styles.surface}>
      <div className={styles.recordings}>{children}</div>
      <section aria-label="Playback controls" className={styles.controls}>
        <div
          ref={rail}
          className={styles.slider}
          onPointerMove={(e) => setHover(describeAt(e.currentTarget, e.clientX))}
          onPointerLeave={() => setHover(null)}
        >
          <div className={styles.track} aria-hidden="true">
            <span className={styles.progress} style={{ width: playhead }} />
            {thinking.map((g) => (
              <i
                key={"idle" + g.start}
                className={styles.thinking}
                data-legend="thinking"
                style={{ left: css(at(g.start)), width: css(at(g.end) - at(g.start)) }}
              />
            ))}
            {missing.map((g, i) => (
              <i
                key={"missing" + i}
                className={styles.missing}
                data-reason={g.reason}
                title={g.label}
                style={{
                  left: css(at(g.start)),
                  width: `max(3px, ${css(at(g.end) - at(g.start))})`,
                }}
              />
            ))}
            {interval && (
              <>
                <i
                  className={styles.outside}
                  title="Before this view opened"
                  style={{ width: css(at(interval.openedAt)) }}
                />
                {interval.closedAt !== null && (
                  <i
                    className={styles.outside}
                    title="After this view closed"
                    style={{ left: css(at(interval.closedAt)), right: 0 }}
                  />
                )}
              </>
            )}
            {ticks.map((tick) => (
              <i
                key={tick.edge + tick.index}
                className={tick.edge === "start" ? styles.step : styles.stepEnd}
                data-status={tick.status}
                {...(tick.edge === "start"
                  ? { "data-step": tick.id }
                  : { "data-step-end": tick.id })}
                style={{ left: css(tick.left) }}
              />
            ))}
          </div>
          {markers.map((group) => (
            <i
              key={"marker" + group.t}
              aria-hidden="true"
              className={styles.marker}
              data-count={group.items.length > 1 ? group.items.length : undefined}
              // Only undecided reviews here: a hollow dot instead of a red one.
              data-level={
                group.items.every((m) => m.kind === "inconclusive") ? "warning" : undefined
              }
              title={markerTitle(group.items)}
              style={{ left: css(group.left) }}
            />
          ))}
          <span aria-hidden="true" className={styles.thumb} style={{ left: playhead }} />
          {tip !== undefined && (
            <output
              className={styles.tip}
              style={{
                left: css(percent(tip)),
                transform: `translateX(-${css(percent(tip))})`,
              }}
            >
              <span className={styles.tipTime}>{timeLabel(timeline.toRun(tip))}</span>
              {tipLines.map((line, i) => (
                <span key={i} className={styles.tipLine}>
                  {line}
                </span>
              ))}
            </output>
          )}
          <input
            id="playback-position"
            aria-label="Playback position"
            type="range"
            min={0}
            max={duration}
            step={1}
            value={Math.round(value)}
            // The value is display time; this is the matching run time for links and tests.
            data-run-time={Math.round(timeline.toRun(value))}
            disabled={!duration}
            aria-valuetext={
              timeLabel(timeline.toRun(value), true) +
              " of " +
              timeLabel(timeline.runDuration, true)
            }
            onChange={(e) => setPreview(Number(e.target.value))}
            onPointerUp={(e) => {
              // Taken where the pointer let go: a touch has no hover before it.
              const snap = rail.current ? describeAt(rail.current, e.clientX).snap : undefined;
              // A click or tap on a chapter or problem marker lands exactly on it.
              if (snap) seek(snap.t, snap.step);
              else seek(timeline.toRun(Number(e.currentTarget.value)));
              setPreview(null);
            }}
            onPointerCancel={() => setPreview(null)}
            onKeyDown={(e) => {
              if (
                !["Home", "End", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(
                  e.key
                )
              )
                return;
              e.preventDefault();
              e.stopPropagation();
              setPreview(null);
              if (e.key === " ") toggle();
              else if (e.key === "Home") seek(0);
              else if (e.key === "End") seek(timeline.runDuration);
              else skip(e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : -1);
            }}
          />
        </div>
        {legend.length > 0 && (
          <ul className={styles.legend} aria-label="Timeline legend">
            {legend.map((item) => (
              <li key={item.key} data-legend={item.key}>
                <i aria-hidden="true" />
                {item.label}
              </li>
            ))}
            {[...new Set(missing.map((m) => m.label))].map((label) => (
              <li key={label} className={styles.legendNote}>
                {label}
              </li>
            ))}
          </ul>
        )}
        <div className={styles.row}>
          <button
            type="button"
            aria-label={playing ? "Pause" : "Play"}
            aria-keyshortcuts="Space"
            disabled={!duration}
            onClick={toggle}
          >
            {playing ? <Pause /> : <Play />}
          </button>
          <span className={styles.time}>
            {timeLabel(time)} <span>of</span> {timeLabel(timeline.runDuration)}
          </span>
          {live && <button onClick={() => seek(timeline.runDuration)}>Go live</button>}
          <select
            aria-label="Playback speed"
            value={speed}
            onChange={(e) => onSpeed(Number(e.target.value))}
          >
            {PLAYBACK_SPEEDS.map((n) => (
              <option value={n} key={n}>
                {n}×
              </option>
            ))}
          </select>
          <Popover.Root>
            <Popover.Trigger asChild>
              <button type="button" aria-label="Playback settings" title="Playback settings">
                <Settings2 />
              </button>
            </Popover.Trigger>
            <Popover.Portal container={fullscreen ? surface : undefined}>
              <Popover.Content
                aria-label="Playback settings"
                align="end"
                side="top"
                collisionPadding={12}
                sideOffset={6}
                className="bg-surface-2 text-fg shadow-[var(--shadow-pop)] border-hairline z-50 grid w-72 max-w-[calc(100vw-2rem)] gap-1 rounded-lg border p-3"
              >
                {(
                  [
                    ["compress", "Shorten thinking time", "Idle time plays in 1 second"],
                    ["camera", "Follow camera", "Zoom in on each action"],
                    ["effects", "Cursor effects", "Clicks, labels and target highlight"],
                    ...(multiView
                      ? [["follow", "Follow active view", "Show the view with the latest action"]]
                      : []),
                  ] as [keyof PlaybackPrefs, string, string][]
                ).map(([key, label, hint]) => (
                  <label key={key} className="text-small flex min-h-11 items-start gap-2 py-1">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={prefs[key]}
                      onChange={(e) => onPrefs({ ...prefs, [key]: e.target.checked })}
                    />
                    <span>
                      <span className="block">{label}</span>
                      <span className="text-caption text-fg-2 block">{hint}</span>
                    </span>
                  </label>
                ))}
                <p className="text-caption text-fg-2 border-hairline border-t pt-2">
                  {ownClock
                    ? "Space play or pause. Shift ← → 5 seconds."
                    : "Space play or pause. ← → previous or next action. [ ] previous or next step. Shift ← → 5 seconds."}
                </p>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
          {options}
          <button
            type="button"
            ref={fullscreenButton}
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            onClick={onFullscreen}
          >
            {fullscreen ? <Minimize /> : <Maximize />}
          </button>
        </div>
      </section>
      <div className={styles.caption} aria-label="Replay caption">
        {caption}
      </div>
    </div>
  );
}
