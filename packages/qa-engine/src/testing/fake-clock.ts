import type { Clock } from "../ports";

export class FakeClock implements Clock {
  constructor(private time = 0) {
    if (!Number.isFinite(time) || time < 0) throw new Error("Invalid clock time");
  }
  now(): number {
    return this.time;
  }
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0 || !Number.isFinite(this.time + ms))
      throw new Error("Clock must advance by finite nonnegative milliseconds");
    this.time += ms;
  }
}
