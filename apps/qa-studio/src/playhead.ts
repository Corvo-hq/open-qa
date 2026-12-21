import { carryTime, type PlaybackTimeline, type PlayerClock } from "@corvo/qa-replay";

/** Player time, and the clock it is on. */
export type Position = { t: number; on: PlayerClock };
/** What the player shows. `rate` is player milliseconds per display millisecond here. */
export type Shown = Position & { playing: boolean; speed: number; rate: number };

/**
 * Where the player is, whether it plays and how fast. This is the only place that knows: the page
 * shows what `shown` says and keeps no copy. It advances in display time, where idle ranges are
 * shorter; everyone else uses player time. A live run can change what player time counts, so a
 * position says which clock it is on.
 */
export class Playhead {
  private playing = false;
  private speed = 1;
  private at = 0;
  private from: number;
  private view: Shown;
  private readonly listeners = new Set<() => void>();
  constructor(
    private timeline: PlaybackTimeline,
    private clock: PlayerClock,
    t: number,
    private readonly wall: () => number = () => performance.now()
  ) {
    this.from = timeline.toDisplay(t);
    this.view = this.read();
  }
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  /** The same object until something changes it. While playing, `tick` does. */
  readonly shown = () => this.view;

  /** Display time. */
  readonly display = () => {
    const passed = this.playing ? (this.wall() - this.at) * this.speed : 0;
    return Math.min(this.timeline.duration, Math.max(0, this.from + passed));
  };
  readonly time = () => {
    const { runDuration } = this.timeline;
    // Going to display time and back can lose a fraction of a millisecond, never a whole one.
    const t = Math.floor(this.timeline.toRun(this.display()) + 1e-6);
    return Math.min(runDuration, Math.max(0, t));
  };
  /** Player time `ms` of display time from here. */
  after(ms: number) {
    return this.timeline.toRun(this.display() + ms);
  }
  private read(): Shown {
    const { clock: on, playing, speed } = this;
    const t = this.time();
    return { t, on, playing, speed, rate: Math.round(this.timeline.rate(t) * 100) / 100 };
  }
  private move(display: number) {
    this.from = display;
    this.at = this.wall();
  }
  private publish() {
    this.view = this.read();
    for (const listener of this.listeners) listener();
  }
  /** Shows where playing has got to, and stops at the end. */
  tick() {
    if (this.playing && this.display() >= this.timeline.duration) this.pause();
    else this.publish();
  }
  seek(t: number) {
    this.move(this.timeline.toDisplay(t));
    this.playing = false;
    this.publish();
  }
  play() {
    const display = this.display();
    this.move(display >= this.timeline.duration ? 0 : display);
    this.playing = true;
    this.publish();
  }
  pause() {
    this.move(this.display());
    this.playing = false;
    this.publish();
  }
  setSpeed(speed: number) {
    this.move(this.display());
    this.speed = speed;
    this.publish();
  }
  /**
   * Uses another timeline or clock, on the same moment, still playing or paused and as fast as
   * before. Goes to `start` when nothing says where that moment is. True when times count from
   * somewhere else than before.
   */
  place(timeline: PlaybackTimeline, clock: PlayerClock, start: number) {
    const from = this.clock;
    const changed = from.basis !== clock.basis;
    if (!changed && this.timeline === timeline && clockId(from) === clockId(clock)) return false;
    const t = this.timeline.toRun(this.display());
    this.timeline = timeline;
    this.clock = clock;
    this.move(timeline.toDisplay(carryTime(t, from, clock) ?? start));
    this.publish();
    return changed;
  }
}
const clockId = (clock: PlayerClock) =>
  clock.basis === "run" ? `run ${clock.offset}` : clock.reason;

/** A position as a time on `clock`, within the player's range. */
export function timeOn(clock: PlayerClock, { t, on }: Position, start: number, duration: number) {
  return Math.min(duration, Math.max(0, Math.floor(carryTime(t, on, clock) ?? start)));
}
