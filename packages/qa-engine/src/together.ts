import type { CompiledStep, ExecutionBarrier } from "./execution-plan";
import type { FireResponse, RunEvent } from "./protocol";

interface Pending {
  barrier: ExecutionBarrier;
  armed: Map<string, string>;
  arrived: Map<string, AbortSignal>;
  passed: Set<string>;
  promise: Promise<FireResponse>;
  resolve(response: FireResponse): void;
  reject(error: unknown): void;
  firing: boolean;
  settled: boolean;
}

export class TogetherTimeoutError extends Error {}

export class Together {
  private readonly pending = new Map<string, Pending>();
  constructor(
    barriers: readonly ExecutionBarrier[],
    private readonly fire: (barrier: ExecutionBarrier, signal: AbortSignal) => Promise<FireResponse>
  ) {
    for (const barrier of barriers) {
      let resolve!: Pending["resolve"];
      let reject!: Pending["reject"];
      const promise = new Promise<FireResponse>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      this.pending.set(barrier.id, {
        barrier,
        armed: new Map(),
        arrived: new Map(),
        passed: new Set(),
        promise,
        resolve,
        reject,
        firing: false,
        settled: false,
      });
    }
  }
  follow(event: RunEvent): void {
    if (event.kind !== "armed" || (event.by !== "agent" && event.by !== "replay")) return;
    const pending = this.pending.get(event.barrier);
    if (pending?.barrier.after[pending.barrier.actors.indexOf(event.actor)] === event.step) {
      pending.armed.set(event.actor, event.step);
      this.release(pending);
    }
  }
  wait(step: CompiledStep, signal: AbortSignal): Promise<FireResponse> {
    const pending = this.pending.get(step.barrier!)!;
    pending.arrived.set(step.actor, signal);
    this.release(pending);
    return pending.promise;
  }
  isFiring(barrier: string): boolean {
    const pending = this.pending.get(barrier)!;
    return pending.firing && !pending.settled;
  }
  private release(pending: Pending): void {
    if (
      !pending.firing &&
      pending.barrier.actors.every(
        (actor) => pending.arrived.has(actor) && pending.armed.has(actor)
      )
    ) {
      pending.firing = true;
      const signal = AbortSignal.any([...pending.arrived.values()]);
      void this.fire(pending.barrier, signal).then(
        (response) => {
          pending.settled = true;
          pending.resolve(response);
        },
        (error) => {
          pending.settled = true;
          pending.reject(signal.aborted ? signal.reason : error);
        }
      );
    }
  }
  missing(barrier: string): string[] {
    const pending = this.pending.get(barrier)!;
    return pending.barrier.actors.filter((actor) => !pending.armed.has(actor));
  }
  passed(step: CompiledStep): boolean {
    const pending = this.pending.get(step.barrier!)!;
    pending.passed.add(step.id);
    return pending.barrier.after.every((id) => pending.passed.has(id));
  }
}
