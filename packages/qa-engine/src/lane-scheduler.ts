import type { CompiledStep } from "./execution-plan";

export interface LaneWait {
  actor: string;
  // Omitted for a lane that has finished all of its steps.
  step?: string;
  waitsFor: string[];
}

export class DeadlockError extends Error {
  constructor(readonly lanes: readonly LaneWait[]) {
    super(
      `Deadlock: ${lanes
        .map(({ actor, step, waitsFor }) =>
          step === undefined
            ? `${actor} has finished`
            : `${actor} at step ${step} waits for ${waitsFor.join(", ")}`
        )
        .join("; ")}`
    );
    this.name = "DeadlockError";
  }
}

interface Waiter {
  step: Pick<CompiledStep, "id" | "after" | "waitFor">;
  resolve(): void;
  reject(error: unknown): void;
}

// The conductor's mediator state: lanes never talk to each other, they wait here for steps
// to pass and signals to be sent. When every lane that has not finished is waiting, none can
// make progress, and every wait rejects with the same DeadlockError.
export class LaneScheduler {
  private readonly passed = new Set<string>();
  private readonly signals = new Set<string>();
  private readonly finished = new Set<string>();
  private readonly waiting = new Map<string, Waiter>();
  private deadlock?: DeadlockError;

  constructor(
    private readonly actors: readonly string[],
    // Owner of every step, to name whose step a lane waits for.
    private readonly stepActors: ReadonlyMap<string, string>
  ) {}

  // Resolves once the step's `after` steps have passed and its wait_for signal was sent.
  wait(
    actor: string,
    step: Pick<CompiledStep, "id" | "after" | "waitFor">,
    signal: AbortSignal
  ): Promise<void> {
    if (this.deadlock) return Promise.reject(this.deadlock);
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.unmet(step).length === 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.waiting.delete(actor);
        reject(signal.reason);
        this.update();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiting.set(actor, {
        step,
        resolve: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      });
      this.update();
    });
  }

  stepPassed(id: string): void {
    this.passed.add(id);
    this.update();
  }
  signalSent(name: string): void {
    this.signals.add(name);
    this.update();
  }
  laneFinished(actor: string): void {
    this.finished.add(actor);
    this.update();
  }

  private unmet(step: Waiter["step"]): string[] {
    return [
      ...step.after
        .filter((id) => !this.passed.has(id))
        .map((id) => `step ${id} (${this.stepActors.get(id) ?? "unknown actor"})`),
      ...(typeof step.waitFor === "string" && !this.signals.has(step.waitFor)
        ? [`signal ${step.waitFor}`]
        : []),
    ];
  }

  private update(): void {
    for (const [actor, waiter] of this.waiting)
      if (this.unmet(waiter.step).length === 0) {
        this.waiting.delete(actor);
        waiter.resolve();
      }
    const stuck = this.actors.every((actor) => this.waiting.has(actor) || this.finished.has(actor));
    if (this.waiting.size === 0 || !stuck) return;
    this.deadlock = new DeadlockError(
      this.actors.map((actor) => {
        const waiter = this.waiting.get(actor);
        return waiter
          ? { actor, step: waiter.step.id, waitsFor: this.unmet(waiter.step) }
          : { actor, waitsFor: [] };
      })
    );
    const waiters = [...this.waiting.values()];
    this.waiting.clear();
    for (const waiter of waiters) waiter.reject(this.deadlock);
  }
}
