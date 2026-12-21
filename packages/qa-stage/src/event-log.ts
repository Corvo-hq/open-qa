import { appendFileSync, existsSync, statSync } from "node:fs";
import { SecretRedactor, type Clock } from "@corvo/qa-engine";
import { runEventSchema, type RunEvent } from "@corvo/qa-engine/protocol";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type EventInput = DistributiveOmit<RunEvent, "seq" | "t">;
export type EventListener = (event: RunEvent) => void;

// Append-only: an event reaches the file before memory and subscribers, so a
// stream never shows an event events.ndjson does not have.
export class EventLog {
  readonly redactor = new SecretRedactor("***");
  private readonly events: RunEvent[] = [];
  private readonly listeners = new Set<EventListener>();

  constructor(
    readonly file: string,
    private readonly clock: Clock
  ) {
    if (existsSync(file) && statSync(file).size > 0) {
      throw new Error(`Event log already has events: ${file}`);
    }
  }

  get seq(): number {
    return this.events.length;
  }

  append(input: EventInput): RunEvent {
    const event = runEventSchema.parse(
      this.redactor.event({
        ...input,
        seq: this.events.length + 1,
        t: this.clock.now(),
      })
    );
    appendFileSync(this.file, `${JSON.stringify(event)}\n`);
    this.events.push(event);
    for (const listener of this.listeners) listener(structuredClone(event));
    return structuredClone(event);
  }

  // seq starts at 1 and has no gaps, so the events after n are the slice from n.
  after(seq: number, limit = Infinity): RunEvent[] {
    const start = Math.max(0, seq);
    return this.events.slice(start, start + limit).map((event) => structuredClone(event));
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
