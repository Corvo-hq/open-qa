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

type OmittedEvents = NonNullable<EvidenceBundle["omittedEvents"]>;
type EvidenceEvent = Extract<RunEvent, { kind: keyof OmittedEvents }> & {
  occurrences?: number;
  lastSeq?: number;
  lastT?: number;
  maxMs?: number;
};
type SizedEvent = { event: EvidenceEvent; chars: number };

function sized(event: EvidenceEvent): SizedEvent {
  // Charge one delimiter per entry. A nonempty JSON array adds one more character.
  return { event, chars: JSON.stringify(event).length + 1 };
}

function fits(count: number, chars: number): boolean {
  return count <= MAX_STEP_EVIDENCE_EVENTS && chars + 1 <= MAX_STEP_EVIDENCE_CHARS;
}

class EventBuffer {
  readonly entries: SizedEvent[] = [];
  private readonly network = new Map<string, number>();
  chars = 0;

  add(entry: SizedEvent): boolean {
    const { event } = entry;
    let networkKey: string | undefined;
    if (event.kind === "network") {
      // Separate views, methods and outcomes so a successful poll never hides a failure.
      networkKey = JSON.stringify([event.view, event.method, event.url, event.status, event.error]);
      const index = this.network.get(networkKey);
      const previous = index === undefined ? undefined : this.entries[index];
      if (index !== undefined && previous?.event.kind === "network") {
        const first = previous.event;
        const summary = sized({
          ...first,
          occurrences: (first.occurrences ?? 1) + 1,
          lastSeq: event.seq,
          lastT: event.t,
          maxMs: Math.max(first.maxMs ?? first.ms, event.ms),
        });
        const chars = this.chars - previous.chars + summary.chars;
        if (!fits(this.entries.length, chars)) return false;
        this.entries[index] = summary;
        this.chars = chars;
        return true;
      }
    }
    if (!fits(this.entries.length + 1, this.chars + entry.chars)) return false;
    if (networkKey !== undefined) this.network.set(networkKey, this.entries.length);
    this.entries.push(entry);
    this.chars += entry.chars;
    return true;
  }
}

export class StepEvidence {
  private readonly decisive = new EventBuffer();
  private background: EventBuffer | undefined = new EventBuffer();
  private readonly samples = new Map<
    "network" | "console",
    { first?: SizedEvent; last?: SizedEvent; count: number }
  >();
  private readonly dropped: OmittedEvents = {};

  add(event: RunEvent): void {
    switch (event.kind) {
      case "action":
        if (controlTools.has(event.tool)) return;
        break;
      case "network":
        if (event.error === undefined && (event.status ?? 0) < 400) {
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
      case "expect_result":
      case "page_error":
      case "page_crash":
        break;
      default:
        return;
    }
    if (!this.decisive.add(sized(event)))
      this.dropped[event.kind] = (this.dropped[event.kind] ?? 0) + 1;
    this.checkBudget();
  }

  private addBackground(event: Extract<EvidenceEvent, { kind: "network" | "console" }>): void {
    const entry = sized(event);
    const sample = fits(1, entry.chars) ? entry : undefined;
    const existing = this.samples.get(event.kind);
    if (existing) {
      existing.last = sample;
      existing.count++;
    } else {
      this.samples.set(event.kind, { first: sample, last: sample, count: 1 });
    }
    if (this.background && !this.background.add(entry)) this.background = undefined;
    this.checkBudget();
  }

  private checkBudget(): void {
    if (
      this.background &&
      !fits(
        this.decisive.entries.length + this.background.entries.length,
        this.decisive.chars + this.background.chars
      )
    )
      this.background = undefined;
  }

  snapshot(): Pick<EvidenceBundle, "events" | "omittedEvents" | "incomplete"> {
    const entries = [...this.decisive.entries];
    const omittedEvents = { ...this.dropped };
    const incomplete = Object.keys(this.dropped).length > 0;
    if (this.background) {
      entries.push(...this.background.entries);
    } else {
      let chars = this.decisive.chars;
      // Give each kind a recent sample first if there is too little room for both ends.
      for (const edge of ["last", "first"] as const) {
        for (const sample of this.samples.values()) {
          const entry = sample[edge];
          if (!entry || entries.includes(entry) || !fits(entries.length + 1, chars + entry.chars))
            continue;
          entries.push(entry);
          chars += entry.chars;
        }
      }
      for (const [kind, { count, first, last }] of this.samples) {
        const retained =
          Number(!!first && entries.includes(first)) +
          Number(last !== first && !!last && entries.includes(last));
        if (count > retained) omittedEvents[kind] = (omittedEvents[kind] ?? 0) + count - retained;
      }
    }
    return {
      events: entries.map(({ event }) => event).sort((a, b) => a.seq - b.seq),
      ...(Object.keys(omittedEvents).length && { omittedEvents }),
      incomplete,
    };
  }
}
