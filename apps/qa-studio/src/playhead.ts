import { carryTime, type PlaybackTimeline, type PlayerClock } from "@corvo/qa-replay";

/**
 * Where the player is. It advances in display time, where idle ranges are shorter; everyone else
 * uses player time. A live run can change what player time counts, so a position says which clock
 * it is on.
 */
export class Playhead {
  playing = false;
  private speed = 1;
  private at = 0;
  private from: number;
  constructor(
    private timeline: PlaybackTimeline,
    private clock: PlayerClock,
    t: number,
    private readonly wall: () => number = () => performance.now()
  ) {
    this.from = timeline.toDisplay(t);
  }
  /** Display time. */
  display() {
    const passed = this.playing ? (this.wall() - this.at) * this.speed : 0;
    return Math.min(this.timeline.duration, Math.max(0, this.from + passed));
  }
  time() {
    const { runDuration } = this.timeline;
    return Math.min(runDuration, Math.max(0, Math.floor(this.timeline.toRun(this.display()))));
  }
  position(): Position {
    return { t: this.time(), on: this.clock };
  }
  get ended() {
    return this.display() >= this.timeline.duration;
  }
  /** Player milliseconds per display millisecond here. */
  rate() {
    return this.timeline.rate(this.time());
  }
  /** Player time `ms` of display time from here. */
  after(ms: number) {
    return this.timeline.toRun(this.display() + ms);
  }
  private move(display: number) {
    this.from = display;
    this.at = this.wall();
  }
  seek(t: number) {
    this.move(this.timeline.toDisplay(t));
    this.playing = false;
  }
  play() {
    this.move(this.ended ? 0 : this.display());
    this.playing = true;
  }
  pause() {
    this.move(this.display());
    this.playing = false;
  }
  setSpeed(speed: number) {
    this.move(this.display());
    this.speed = speed;
  }
  /**
   * Uses another timeline or clock, on the same moment, still playing or paused and as fast as
   * before. Goes to `start` when nothing says where that moment is. True when the clock changed.
   */
  place(timeline: PlaybackTimeline, clock: PlayerClock, start: number) {
    const changed = this.clock.basis !== clock.basis;
    if (changed || this.timeline !== timeline) {
      const t = this.timeline.toRun(this.display());
      this.timeline = timeline;
      this.move(timeline.toDisplay(carryTime(t, this.clock, clock) ?? start));
    }
    this.clock = clock;
    return changed;
  }
}

export type Position = { t: number; on: PlayerClock };
/** A position as a time on `clock`, within the player's range. */
export function timeOn(clock: PlayerClock, { t, on }: Position, start: number, duration: number) {
  return Math.min(duration, Math.max(0, Math.floor(carryTime(t, on, clock) ?? start)));
}
