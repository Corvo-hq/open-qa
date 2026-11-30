"use client";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Maximize, Minimize, Pause, Play } from "lucide-react";
import { timeLabel } from "./run-time";
import type { RunDetail } from "./run-types";
import styles from "./player-surface.module.css";

interface Props {
  children: ReactNode;
  options: ReactNode;
  live: boolean;
  playing: boolean;
  fullscreen: boolean;
  fullscreenButton: RefObject<HTMLButtonElement | null>;
  onFullscreen: () => void;
  speed: number;
  onSpeed: (speed: number) => void;
  toggle: () => void;
  seek: (t: number) => void;
  time: number;
  now: () => number;
  duration: number;
  data: RunDetail;
  interval?: RunDetail["recordings"][number]["interval"];
}

export function PlayerSurface({
  children,
  options,
  live,
  playing,
  fullscreen,
  fullscreenButton,
  onFullscreen,
  speed,
  onSpeed,
  toggle,
  seek,
  time,
  now,
  duration,
  data,
  interval,
}: Props) {
  const [preview, setPreview] = useState<number | null>(null);
  const [hover, setHover] = useState<{ time: number; name?: string } | null>(null);
  const [idle, setIdle] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = surface.current;
    if (!node || !playing) return;
    let timer: ReturnType<typeof setTimeout>;
    const reveal = () => {
      setIdle(false);
      clearTimeout(timer);
      timer = setTimeout(() => setIdle(true), 2200);
    };
    reveal();
    node.addEventListener("pointermove", reveal);
    node.addEventListener("pointerdown", reveal);
    node.addEventListener("keydown", reveal);
    return () => {
      clearTimeout(timer);
      node.removeEventListener("pointermove", reveal);
      node.removeEventListener("pointerdown", reveal);
      node.removeEventListener("keydown", reveal);
    };
  }, [playing]);
  const rail = useRef<HTMLDivElement>(null);
  const scrubbing = preview !== null;
  useEffect(() => {
    const node = rail.current;
    if (!node || !playing || scrubbing || !duration) return;
    let frame: number;
    const paint = () => {
      node.style.setProperty("--playhead", (100 * now()) / duration + "%");
      frame = requestAnimationFrame(paint);
    };
    paint();
    return () => {
      cancelAnimationFrame(frame);
      node.style.removeProperty("--playhead");
    };
  }, [playing, scrubbing, duration, now]);
  const percent = (n: number) => Math.min(100, Math.max(0, (100 * n) / (duration || 1))) + "%";
  const value = preview ?? time;
  const playhead = `var(--playhead, ${percent(value)})`;
  const tip = preview ?? hover?.time;
  return (
    <div
      className={styles.surface}
      ref={surface}
      data-playing={playing}
      data-idle={playing && idle && preview === null}
    >
      {children}
      <section aria-label="Playback controls" className={styles.controls}>
        <div
          ref={rail}
          className={styles.slider}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const time = Math.round(
              duration * Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
            );
            let distance = (6 * duration) / rect.width;
            let name: string | undefined;
            for (const step of data.steps) {
              const delta = Math.abs(step.seek - time);
              if (delta <= distance) {
                name = delta === distance && name ? name + ", " + step.name : step.name;
                distance = delta;
              }
            }
            setHover({ time, name });
          }}
          onPointerLeave={() => setHover(null)}
        >
          <div className={styles.track} aria-hidden="true">
            <span className={styles.progress} style={{ width: playhead }} />
            {data.inactivity?.map((g) => (
              <i
                key={g.start}
                className={styles.gap}
                title={`Skipping inactivity ${timeLabel(g.start)}–${timeLabel(g.end)}`}
                style={{ left: percent(g.start), width: percent(g.end - g.start) }}
              />
            ))}
            {interval && (
              <>
                <i
                  className={styles.outside}
                  title="Before this view opened"
                  style={{ width: percent(interval.openedAt) }}
                />
                {interval.closedAt !== null && (
                  <i
                    className={styles.outside}
                    title="After this view closed"
                    style={{ left: percent(interval.closedAt), right: 0 }}
                  />
                )}
              </>
            )}
            {data.steps.map((s, i) => (
              <i key={i} className={styles.step} style={{ left: percent(s.seek) }} />
            ))}
            {data.steps
              .filter((s) => s.failure !== null)
              .map((s) => (
                <i
                  key={s.id}
                  className={styles.failure}
                  title="Failure"
                  style={{ left: percent(s.failure!) }}
                />
              ))}
          </div>
          <span aria-hidden="true" className={styles.thumb} style={{ left: playhead }} />
          {tip !== undefined && (
            <output
              className={styles.tip}
              style={{ left: percent(tip), transform: `translateX(-${percent(tip)})` }}
            >
              {timeLabel(tip)}
              {hover?.name && <span className="ms-1.5">{hover.name}</span>}
            </output>
          )}
          <input
            id="playback-position"
            aria-label="Playback position"
            type="range"
            min={0}
            max={duration}
            step={1}
            value={value}
            disabled={!duration}
            aria-valuetext={timeLabel(value, true) + " of " + timeLabel(duration, true)}
            onChange={(e) => setPreview(Number(e.target.value))}
            onPointerUp={(e) => {
              seek(Number(e.currentTarget.value));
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
              else
                seek(
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? duration
                      : time +
                        (["ArrowRight", "ArrowUp"].includes(e.key) ? 1 : -1) *
                          (e.shiftKey ? 5000 : 1000)
                );
            }}
          />
        </div>
        <div className={styles.row}>
          <button
            type="button"
            aria-label={playing ? "Pause" : "Play"}
            disabled={!duration}
            onClick={toggle}
          >
            {playing ? <Pause /> : <Play />}
          </button>
          <span className={styles.time}>
            {timeLabel(value)} <span>of</span> {timeLabel(duration)}
          </span>
          {live && <button onClick={() => seek(duration)}>Go live</button>}
          <select
            aria-label="Playback speed"
            value={speed}
            onChange={(e) => onSpeed(Number(e.target.value))}
          >
            {[0.5, 1, 1.5, 2].map((n) => (
              <option value={n} key={n}>
                {n}×
              </option>
            ))}
          </select>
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
    </div>
  );
}
