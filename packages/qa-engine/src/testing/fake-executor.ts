import type { Executor, Placement, ProvisionSpec, StageHandle } from "../ports";

export class FakeStageHandle implements StageHandle {
  disposed = false;
  disposeCount = 0;
  constructor(
    readonly endpoint: string,
    readonly placement: Placement,
    readonly conductorToken: string,
    readonly actorTokens: Readonly<Record<string, string>>
  ) {}
  async asyncDispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeCount++;
  }
}

export class FakeExecutor implements Executor {
  readonly provisions: ProvisionSpec[] = [];
  readonly handles: FakeStageHandle[] = [];
  async provision(spec: ProvisionSpec, signal?: AbortSignal): Promise<StageHandle> {
    signal?.throwIfAborted();
    if (spec.placement === "local-host" && spec.views?.some((view) => view.surface === "desktop")) {
      throw new Error("local-host does not support desktop views");
    }
    const index = this.handles.length + 1;
    const handle = new FakeStageHandle(
      `http://fake-stage-${index}`,
      spec.placement,
      `fake-conductor-${index}`,
      Object.fromEntries(spec.actors.map((actor) => [actor, `fake-actor-${index}-${actor}`]))
    );
    this.provisions.push(structuredClone(spec));
    this.handles.push(handle);
    return handle;
  }
}
