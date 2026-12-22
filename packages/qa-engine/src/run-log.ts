import type { Clock, RunStore, StageClient } from "./ports";
import { parseRunEvent, type RunEvent, type StageClock } from "./protocol";
import { SecretRedactor } from "./secret-redactor";

export { SecretRedactor } from "./secret-redactor";

type Unsequenced<E> = E extends RunEvent ? Omit<E, "seq" | "t"> : never;
export type UnsequencedRunEvent = Unsequenced<RunEvent>;

// The conductor is the run's only writer: it merges its own events with the stage's
// into one log, assigning run sequence numbers, putting the stage's times on the run's clock and
// keeping time nondecreasing.
export class RunLog {
  private seq = 0;
  private t = 0;
  private writes: Promise<void> = Promise.resolve();
  private failure: { error: unknown } | undefined;
  /** Run time minus stage time. Until it is known, a stage event counts from its arrival. */
  private stageOffset: number | undefined;
  constructor(
    private readonly store: RunStore,
    private readonly runId: string,
    private readonly clock: Clock,
    private readonly startedAt: number,
    private readonly redactor: SecretRedactor,
    private readonly onEvent?: (event: RunEvent) => void
  ) {}

  /** Whole milliseconds since the run started. */
  now(): number {
    return Math.floor(this.clock.now() - this.startedAt);
  }
  conductor(event: UnsequencedRunEvent): void {
    this.write({ ...event, t: this.now() } as Omit<RunEvent, "seq">);
  }
  stage(event: RunEvent): void {
    const { seq: _stageSeq, ...rest } = event;
    const t = this.stageOffset === undefined ? this.now() : event.t + this.stageOffset;
    this.write({ ...rest, t } as Omit<RunEvent, "seq">);
  }
  /**
   * Logs what the run knows about the stage's clock, and uses the offset from here on. It is about
   * the log, not a moment in it, so it takes the last event's time: one of its own would hold up a
   * stage event that happened earlier and is still on its way.
   */
  stageClock(clock: StageClock): void {
    this.write({ kind: "stage_clock", by: "conductor", clock, t: this.t } as Omit<RunEvent, "seq">);
    if ("offset" in clock) this.stageOffset = clock.offset;
  }
  // Rejects with the first failed write; later writes are dropped after a failure.
  async flush(): Promise<void> {
    await this.writes;
    if (this.failure) throw this.failure.error;
  }

  private write(event: Omit<RunEvent, "seq">): void {
    const entry = parseRunEvent(
      this.redactor.event({ ...event, seq: this.seq + 1, t: Math.max(this.t, event.t) }),
      "Run log"
    );
    // Reject invalid input before enqueuing it so cleanup can still persist a failed verdict.
    this.onEvent?.(entry);
    this.seq = entry.seq;
    this.t = entry.t;
    this.writes = this.writes.then(async () => {
      if (this.failure) return;
      try {
        await this.store.appendEvents(this.runId, [entry]);
      } catch (error) {
        this.failure = { error };
      }
    });
  }
}

const POLL_MS = 10;

// Stage adapters may stream forever (SSE) or return a finite snapshot (FakeStage).
// A finished pass waits for the next nudge before reading again from the cursor.
export class StageEventPump {
  private cursor = 0;
  // Agent and program actions delivered per actor: lanes run concurrently, each waits only for its own.
  private readonly actorActions = new Map<string, number>();
  private pending = false;
  private stopping = false;
  private wake: () => void = () => {};
  private delivered: () => void = () => {};
  private failure: { error: unknown } | undefined;
  private readonly controller = new AbortController();
  private readonly done: Promise<void>;
  constructor(
    private readonly stage: StageClient,
    private readonly onEvent: (event: RunEvent) => void
  ) {
    this.done = this.loop();
  }

  nudge(): void {
    this.pending = true;
    this.wake();
  }
  // Waits until the stage has delivered `count` of the actor's agent or program actions; false once
  // `timeoutMs` passes or `signal` aborts, which the poll notices within POLL_MS.
  async awaitActorActions(
    actor: string,
    count: number,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while ((this.actorActions.get(actor) ?? 0) < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || this.failure || signal.aborted) return false;
      this.nudge();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        this.delivered = resolve;
        timer = setTimeout(resolve, Math.min(POLL_MS, remaining));
      });
      clearTimeout(timer);
    }
    return true;
  }
  // A streaming adapter keeps delivering for graceMs; a finite one stops after a final pass.
  abort(): void {
    this.controller.abort();
    this.nudge();
  }
  async stop(graceMs: number): Promise<void> {
    this.stopping = true;
    this.nudge();
    const timer = setTimeout(() => this.controller.abort(), graceMs);
    try {
      await this.done;
    } finally {
      clearTimeout(timer);
    }
    if (this.failure) throw this.failure.error;
  }

  private async loop(): Promise<void> {
    try {
      for (;;) {
        this.pending = false;
        for await (const event of this.stage.events(this.cursor, this.controller.signal)) {
          if (event.seq <= this.cursor) continue;
          this.cursor = event.seq;
          if (
            event.kind === "action" &&
            (event.by === "agent" || event.by === "program") &&
            event.actor !== undefined
          )
            this.actorActions.set(event.actor, (this.actorActions.get(event.actor) ?? 0) + 1);
          this.onEvent(event);
          this.delivered();
        }
        if (this.controller.signal.aborted || (this.stopping && !this.pending)) return;
        if (!this.pending) await new Promise<void>((resolve) => (this.wake = resolve));
      }
    } catch (error) {
      if (!this.controller.signal.aborted) this.failure = { error };
    }
  }
}
