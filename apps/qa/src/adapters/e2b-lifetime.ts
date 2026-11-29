import { e2bOperation, type QaSandbox } from "./e2b-client";
import { bounded } from "./e2b-bounded";

export const E2B_LEASE_MS = 120_000;
export const E2B_RENEW_MS = 30_000;
export const E2B_FINALIZATION_MS = 60 * 60_000;
export const E2B_MAX_LIFETIME_MS = 24 * 60 * 60_000;

export class E2bLifetime {
  private readonly started = performance.now();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly deadline: ReturnType<typeof setTimeout>;
  private renewing?: Promise<void>;
  private disposal?: Promise<void>;
  private failure?: Error;
  private stopped = false;

  constructor(
    private readonly sandbox: QaSandbox,
    private readonly limitMs: number
  ) {
    this.deadline = setTimeout(() => {
      this.failure = new Error("QA_E2B_TIMEOUT: total sandbox lifetime exceeded");
      void this.dispose().catch(() => {});
    }, limitMs);
    this.deadline.unref();
    this.schedule();
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.renewing = this.renew();
    }, E2B_RENEW_MS);
    this.timer.unref();
  }

  private async renew(): Promise<void> {
    try {
      const remaining = Math.floor(this.limitMs - (performance.now() - this.started));
      if (remaining <= 0 || this.stopped) return;
      await e2bOperation("QA_E2B_RENEW_FAILED", () =>
        bounded(
          this.sandbox.setTimeout(Math.min(E2B_LEASE_MS, remaining)),
          AbortSignal.timeout(10_000)
        )
      );
      if (!this.stopped) this.schedule();
    } catch {
      this.failure = new Error("QA_E2B_RENEW_FAILED: sandbox lifetime renewal failed");
      // The provider still has a finite TTL if kill fails or the host disappears.
      void this.dispose().catch(() => {});
    }
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.deadline);
    return (this.disposal = (async () => {
      // Finish an in-flight renewal before kill so it cannot extend a disposed VM.
      await this.renewing;
      await e2bOperation("QA_E2B_KILL_FAILED", () =>
        bounded(this.sandbox.kill(), AbortSignal.timeout(10_000))
      );
      if (this.failure) throw this.failure;
    })());
  }
}
