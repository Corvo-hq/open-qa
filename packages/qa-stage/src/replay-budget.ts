export const REPLAY_LIMITS = {
  messageBytes: 10 * 1024 * 1024,
  snapshotBytes: 8 * 1024 * 1024,
  eventBytes: 1024 * 1024,
  viewBytes: 256 * 1024 * 1024,
  events: 200000,
  segments: 256,
  messagesPerSecond: 100,
  beginsPerSecond: 4,
  consecutiveRateDrops: 10,
};
export class ReplayBudget {
  bytes = 0;
  events = 0;
  segments = 0;
  private window = -Infinity;
  private messages = 0;
  private begins = 0;
  private rateDrops = 0;
  admit(bytes: number, begin: boolean, now: number): "accept" | "drop" | "stop" {
    if (now - this.window >= 1000) {
      this.window = now;
      this.messages = 0;
      this.begins = 0;
    }
    const messages = ++this.messages;
    if (begin) this.begins++;
    if (
      messages > REPLAY_LIMITS.messagesPerSecond ||
      (begin && this.begins > REPLAY_LIMITS.beginsPerSecond)
    )
      return ++this.rateDrops >= REPLAY_LIMITS.consecutiveRateDrops ? "stop" : "drop";
    if (bytes > REPLAY_LIMITS.messageBytes) return "drop";
    if (begin && this.segments >= REPLAY_LIMITS.segments) return "stop";
    this.rateDrops = 0;
    if (begin) this.segments++;
    return "accept";
  }
  event(bytes: number) {
    // Include an allowance for the persisted envelope and index/checkpoint data.
    if (this.bytes + bytes + 512 > REPLAY_LIMITS.viewBytes || this.events >= REPLAY_LIMITS.events)
      return false;
    this.bytes += bytes + 512;
    this.events++;
    return true;
  }
}
