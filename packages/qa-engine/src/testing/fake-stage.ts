import type { Clock, StageClient } from "../ports";
import type {
  ExecuteToolsRequest,
  ExecuteToolsResponse,
  FireRequest,
  FireResponse,
  SetStepRequest,
  CloseViewRequest,
  CloseViewResponse,
  ExpectRequest,
  ExpectResponse,
  FlushArtifactsRequest,
  FlushArtifactsResponse,
  HealthResponse,
  OpenViewRequest,
  OpenViewResponse,
  RenderViewRequest,
  RenderViewResponse,
  RecordStartRequest,
  RecordStartResponse,
  RecordStopRequest,
  RecordStopResponse,
  RunEvent,
} from "../protocol";
import { FakeClock } from "./fake-clock";

type EventInput = RunEvent extends infer E
  ? E extends RunEvent
    ? Omit<E, "seq" | "t">
    : never
  : never;
export class FakeStage implements StageClient {
  readonly toolRequests: ExecuteToolsRequest["calls"] = [];
  async executeTools(
    request: ExecuteToolsRequest,
    signal?: AbortSignal
  ): Promise<ExecuteToolsResponse> {
    signal?.throwIfAborted();
    this.toolRequests.push(...structuredClone(request.calls));
    return {
      results: request.calls.map(({ actor, tool, args }) => {
        this.append({
          kind: "action",
          by: "program",
          actor,
          step: this.currentSteps.get(actor),
          tool,
          args,
          data: {},
          ok: true,
          ms: 0,
        });
        return { ok: true, data: {}, ms: 0 };
      }),
    };
  }

  readonly fireRequests: FireRequest[] = [];
  readonly stepRequests: SetStepRequest[] = [];
  readonly currentSteps = new Map<string, string>();
  readonly openRequests: OpenViewRequest[] = [];
  readonly renderRequests: RenderViewRequest[] = [];
  readonly views = new Map<string, OpenViewResponse>();
  private readonly templates = new Map<string, "chat" | "email" | "telegram">();
  readonly expectRequests: ExpectRequest[] = [];
  readonly flushRequests: FlushArtifactsRequest[] = [];
  private readonly history: RunEvent[] = [];
  private readonly recording = new Set<string>();
  private expectIndex = 0;
  constructor(
    private readonly clock: Clock = new FakeClock(),
    private readonly results: readonly ExpectResponse[] = []
  ) {}

  async fire(request: FireRequest, signal?: AbortSignal): Promise<FireResponse> {
    signal?.throwIfAborted();
    this.fireRequests.push(structuredClone(request));
    const response = {
      barrier: request.barrier,
      actions: request.actors.map((actor) => ({
        actor,
        step: this.currentSteps.get(actor)!,
        tool: "test_send",
        startedAt: this.clock.now(),
        ok: true,
      })),
      maxSkewMs: 0,
    };
    this.append({ kind: "together_fired", by: "conductor", ...response });
    return response;
  }
  async setStep(request: SetStepRequest, signal?: AbortSignal): Promise<SetStepRequest> {
    signal?.throwIfAborted();
    this.stepRequests.push(structuredClone(request));
    if (request.step === undefined) this.currentSteps.delete(request.actor);
    else this.currentSteps.set(request.actor, request.step);
    return structuredClone(request);
  }
  async openView(request: OpenViewRequest, signal?: AbortSignal): Promise<OpenViewResponse> {
    signal?.throwIfAborted();
    if (this.views.has(request.view)) throw new Error(`View already open: ${request.view}`);
    this.openRequests.push(structuredClone(request));
    const response: OpenViewResponse = {
      actor: request.actor,
      view: request.view,
      type: request.type === "rendered" ? "rendered" : "page",
      url: request.type === "rendered" ? "http://stage.invalid/rendered" : request.url,
      ...("viewport" in request && request.viewport ? { viewport: request.viewport } : {}),
    };
    this.views.set(request.view, structuredClone(response));
    if (request.type === "rendered") this.templates.set(request.view, request.template);
    this.append({
      kind: "view_opened",
      by: "conductor",
      actor: request.actor,
      view: request.view,
      type: response.type,
      url: response.url,
    });
    return structuredClone(response);
  }
  async renderView(request: RenderViewRequest, signal?: AbortSignal): Promise<RenderViewResponse> {
    signal?.throwIfAborted();
    this.requireView(request.view);
    if (this.templates.get(request.view) !== request.content.template)
      throw new Error("Content must match the rendered view template");
    this.renderRequests.push(structuredClone(request));
    return { view: request.view, rendered: true };
  }
  async closeView(request: CloseViewRequest, signal?: AbortSignal): Promise<CloseViewResponse> {
    signal?.throwIfAborted();
    this.requireView(request.view);
    if (this.recording.has(request.view)) {
      this.recording.delete(request.view);
      this.append({
        kind: "record_stopped",
        by: "conductor",
        view: request.view,
        format: "rrweb",
        index: this.index(request.view),
      });
    }
    this.views.delete(request.view);
    this.templates.delete(request.view);
    this.append({ kind: "view_closed", by: "conductor", view: request.view });
    return { view: request.view, closed: true };
  }
  async expect(request: ExpectRequest, signal?: AbortSignal): Promise<ExpectResponse> {
    signal?.throwIfAborted();
    if (request.view !== undefined) {
      const view = this.requireView(request.view);
      if (view.actor !== request.actor) throw new Error("Actor does not own view");
    }
    const response = this.results[this.expectIndex++];
    if (!response) throw new Error("No configured expect result remaining");
    const { condition, ...result } = response;
    this.expectRequests.push(structuredClone(request));
    this.append({
      kind: "expect_result",
      by: "conductor",
      actor: request.actor,
      view: request.view,
      step: request.step,
      condition: condition ?? request.condition,
      result,
    });
    return structuredClone(response);
  }
  async recordStart(
    request: RecordStartRequest,
    signal?: AbortSignal
  ): Promise<RecordStartResponse> {
    signal?.throwIfAborted();
    const views = this.recordViews(request.views);
    for (const view of views) {
      if (this.recording.has(view)) throw new Error(`View already recording: ${view}`);
    }
    for (const view of views) {
      this.recording.add(view);
      this.append({
        kind: "record_started",
        by: "conductor",
        view,
        format: "rrweb",
        index: this.index(view),
      });
    }
    return {
      format: "rrweb",
      recordings: views.map((view) => ({ view, index: this.index(view) })),
    };
  }
  async recordStop(request: RecordStopRequest, signal?: AbortSignal): Promise<RecordStopResponse> {
    signal?.throwIfAborted();
    const views = request.views === "all" ? [...this.recording] : this.recordViews(request.views);
    for (const view of views) {
      if (!this.recording.has(view)) throw new Error(`View is not recording: ${view}`);
    }
    for (const view of views) {
      this.recording.delete(view);
      this.append({
        kind: "record_stopped",
        by: "conductor",
        view,
        format: "rrweb",
        index: this.index(view),
      });
    }
    return {
      format: "rrweb",
      recordings: views.map((view) => ({ view, index: this.index(view) })),
    };
  }
  async flushArtifacts(
    request: FlushArtifactsRequest,
    signal?: AbortSignal
  ): Promise<FlushArtifactsResponse> {
    signal?.throwIfAborted();
    this.flushRequests.push(structuredClone(request));
    return { artifacts: [] };
  }
  async health(signal?: AbortSignal): Promise<HealthResponse> {
    signal?.throwIfAborted();
    return { status: "ready", t: this.clock.now() };
  }
  async *events(afterSeq: number, signal?: AbortSignal): AsyncIterable<RunEvent> {
    for (const event of this.history.filter((item) => item.seq > afterSeq)) {
      if (signal?.aborted) return;
      yield structuredClone(event);
    }
  }
  append(event: EventInput): RunEvent {
    const entry = structuredClone({
      ...event,
      seq: this.history.length + 1,
      t: this.clock.now(),
    }) as RunEvent;
    this.history.push(entry);
    return structuredClone(entry);
  }
  private requireView(view: string): OpenViewResponse {
    const result = this.views.get(view);
    if (!result) throw new Error(`Unknown view: ${view}`);
    return result;
  }
  private recordViews(views: RecordStartRequest["views"]): string[] {
    const selected = views === "all" ? [...this.views.keys()] : [...new Set(views)];
    selected.forEach((view) => this.requireView(view));
    return selected;
  }
  private index(view: string): string {
    return `views/${view}/index.json`;
  }
}
