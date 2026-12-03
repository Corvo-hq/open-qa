import { MAX_STEP_EVIDENCE_EVENTS, type EvidenceBundle, type RunEvent } from "./protocol";

const MAX_STEP_EVIDENCE_CHARS = 96_000;
const controlTools = new Set([
  "step_done",
  "step_blocked",
  "vars_set",
  "vars_get",
  "signal_send",
  "arm",
]);
const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

type OmittedEvents = NonNullable<EvidenceBundle["omittedEvents"]>;
type EvidenceEvent = Extract<RunEvent, { kind: keyof OmittedEvents }> & {
  occurrences?: number;
  lastSeq?: number;
  lastT?: number;
  maxMs?: number;
};
type SizedEvent = { event: EvidenceEvent; chars: number };
type EventKey = number | string;
type BackgroundKind = "network" | "console";
type Samples = { first?: EventKey; last?: EventKey; count: number };

function sized(event: EvidenceEvent): SizedEvent {
  // Charge one delimiter per entry. A nonempty JSON array adds one more character.
  return { event, chars: JSON.stringify(event).length + 1 };
}

function fits(count: number, chars: number): boolean {
  return count <= MAX_STEP_EVIDENCE_EVENTS && chars + 1 <= MAX_STEP_EVIDENCE_CHARS;
}

class EventBuffer {
  readonly entries = new Map<EventKey, SizedEvent>();
  chars = 0;

  add(event: EvidenceEvent, reserveEdges = false): EventKey | undefined {
    let key: EventKey = event.seq;
    if (event.kind === "network") {
      // Separate views, methods and outcomes so a successful poll never hides a failure.
      key = JSON.stringify([event.view, event.method, event.url, event.status, event.error]);
    } else if (event.kind === "console") {
      key = JSON.stringify([event.view, event.level, event.text]);
    }
    const previous = this.entries.get(key);
    const first = previous?.event;
    const entry = sized(
      first
        ? {
            ...first,
            occurrences: (first.occurrences ?? 1) + 1,
            lastSeq: event.seq,
            lastT: event.t,
            ...(first.kind === "network" &&
              event.kind === "network" && { maxMs: Math.max(first.maxMs ?? first.ms, event.ms) }),
          }
        : event
    );
    const count = this.entries.size + (previous ? 0 : 1);
    const chars = this.chars - (previous?.chars ?? 0) + entry.chars;
    if (!fits(1, entry.chars) || (!reserveEdges && !fits(count, chars))) return undefined;
    this.entries.set(key, entry);
    this.chars = chars;
    return key;
  }

  trimMiddle(samples: Iterable<Samples>): void {
    if (fits(this.entries.size, this.chars)) return;
    const edges = new Set<EventKey | undefined>();
    for (const { first, last } of samples) {
      edges.add(first);
      edges.add(last);
    }
    // Keep at most two edge entries per kind if the edges alone exceed the budget.
    // Snapshot selection will fit what it can alongside the decisive evidence.
    for (const [key, entry] of this.entries) {
      if (edges.has(key)) continue;
      this.entries.delete(key);
      this.chars -= entry.chars;
      if (fits(this.entries.size, this.chars)) break;
    }
  }
}

export class StepEvidence {
  private readonly actionsAndAssertions = new EventBuffer();
  private readonly decisive = new EventBuffer();
  private readonly background = new EventBuffer();
  private readonly samples = new Map<BackgroundKind, Samples>();
  private readonly dropped: OmittedEvents = {};

  add(event: RunEvent): void {
    let buffer = this.decisive;
    switch (event.kind) {
      case "action":
        if (controlTools.has(event.tool)) return;
        buffer = this.actionsAndAssertions;
        break;
      case "expect_result":
        buffer = this.actionsAndAssertions;
        break;
      case "network":
        if (
          safeMethods.has(event.method.toUpperCase()) &&
          event.error === undefined &&
          (event.status ?? 0) < 400
        ) {
          this.addBackground(event);
          return;
        }
        break;
      case "console":
        if (event.level !== "error" && event.level !== "assert") {
          this.addBackground(event);
          return;
        }
        break;
      case "page_error":
      case "page_crash":
        break;
      default:
        return;
    }
    if (buffer.add(event) === undefined)
      this.dropped[event.kind] = (this.dropped[event.kind] ?? 0) + 1;
  }

  private addBackground(event: Extract<EvidenceEvent, { kind: BackgroundKind }>): void {
    const sample = this.background.add(event, true);
    const existing = this.samples.get(event.kind);
    if (existing) {
      if (sample !== undefined) {
        existing.first ??= sample;
        existing.last = sample;
      }
      existing.count++;
    } else {
      this.samples.set(event.kind, { first: sample, last: sample, count: 1 });
    }
    this.background.trimMiddle(this.samples.values());
  }

  snapshot(): Pick<EvidenceBundle, "events" | "omittedEvents" | "incomplete"> {
    const entries = [...this.actionsAndAssertions.entries.values()];
    const omittedEvents = { ...this.dropped };
    let incomplete = Object.keys(this.dropped).length > 0;
    let chars = this.actionsAndAssertions.chars;
    const append = (entry: SizedEvent) => {
      if (!fits(entries.length + 1, chars + entry.chars)) return false;
      entries.push(entry);
      chars += entry.chars;
      return true;
    };
    for (const entry of this.decisive.entries.values()) {
      if (append(entry)) continue;
      const { kind, occurrences = 1 } = entry.event;
      omittedEvents[kind] = (omittedEvents[kind] ?? 0) + occurrences;
      incomplete = true;
    }
    const retained = new Set<SizedEvent>();
    const observed: OmittedEvents = {};
    const keep = (entry: SizedEvent) => {
      if (retained.has(entry) || !append(entry)) return;
      retained.add(entry);
      const { kind, occurrences = 1 } = entry.event;
      observed[kind] = (observed[kind] ?? 0) + occurrences;
    };
    // Give each kind a recent sample first if there is too little room for both ends.
    for (const edge of ["last", "first"] as const) {
      for (const sample of this.samples.values()) {
        const key = sample[edge];
        const entry = key === undefined ? undefined : this.background.entries.get(key);
        if (entry) keep(entry);
      }
    }
    for (const entry of this.background.entries.values()) keep(entry);
    for (const [kind, { count }] of this.samples) {
      const omitted = count - (observed[kind] ?? 0);
      if (omitted > 0) omittedEvents[kind] = (omittedEvents[kind] ?? 0) + omitted;
    }
    return {
      events: entries.map(({ event }) => event).sort((a, b) => a.seq - b.seq),
      ...(Object.keys(omittedEvents).length && { omittedEvents }),
      incomplete,
    };
  }
}
