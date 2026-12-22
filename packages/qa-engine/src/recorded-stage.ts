import type { StageClient } from "./ports";
import type { EventBy, RecordStartResponse, RunEvent } from "./protocol";
import type { UnsequencedRunEvent } from "./run-log";

type Recorded = Extract<
  UnsequencedRunEvent,
  {
    kind:
      | "view_opened"
      | "view_closed"
      | "expect_result"
      | "record_started"
      | "record_stopped"
      | "together_fired"
      | "together_warning";
  }
>;

// Logs each control call's result when its response arrives, so the run log follows cause
// and effect even when the stage's own event stream lags behind its control API. The stage
// also reports these results, marked by: "conductor"; each event is kept once, from whichever
// copy arrives first. Copies match on their whole content, so concurrent calls never pair up
// with each other's results.
export class StageRecorder {
  // View name to rrweb index, for views the stage is recording.
  private readonly recording = new Map<string, string>();
  private readonly awaitingEcho = new Map<string, number>();
  private readonly echoedFirst = new Map<string, number>();
  constructor(
    private readonly log: (event: UnsequencedRunEvent) => void,
    private readonly forward: (event: RunEvent) => void,
    private readonly onRecord: () => void = () => {}
  ) {}

  // Receives the stage's own by: "conductor" events.
  echo(event: RunEvent): void {
    const key = echoKey(event);
    if (take(this.awaitingEcho, key)) return;
    add(this.echoedFirst, key);
    this.forward(event);
  }

  wrap(stage: StageClient, by: Extract<EventBy, "conductor" | "hook">): StageClient {
    const recordings = (
      kind: "record_started" | "record_stopped",
      response: RecordStartResponse
    ) => {
      for (const { view, index } of response.recordings) {
        if (kind === "record_started") this.recording.set(view, index);
        else this.recording.delete(view);
        this.record({ kind, by, view, format: response.format, index });
      }
    };
    return {
      ...(by === "conductor" && stage.captureEvidence
        ? ({
            captureEvidence: (request, signal) => stage.captureEvidence!(request, signal),
          } satisfies Partial<StageClient>)
        : {}),
      ...(stage.replay ? { replay: (request, signal) => stage.replay!(request, signal) } : {}),
      ...(stage.addRedactions
        ? ({
            addRedactions: (request, signal) => stage.addRedactions!(request, signal),
          } satisfies Partial<StageClient>)
        : {}),
      ...(stage.executeTools
        ? ({
            executeTools: (request, signal) => stage.executeTools!(request, signal),
          } satisfies Partial<StageClient>)
        : {}),
      fire: async (request, signal) => {
        const response = await stage.fire(request, signal);
        this.record({ kind: "together_fired", by, ...response });
        if (response.maxSkewMs > 100)
          this.record({
            kind: "together_warning",
            by,
            barrier: response.barrier,
            maxSkewMs: response.maxSkewMs,
            message: "Together release exceeded 100ms",
          });
        return response;
      },
      setStep: (request, signal) => stage.setStep(request, signal),
      renderView: (request, signal) => stage.renderView(request, signal),
      openView: async (request, signal) => {
        const view = await stage.openView(request, signal);
        this.record({
          kind: "view_opened",
          ...(view.isolation && { isolation: view.isolation }),
          by,
          actor: view.actor,
          view: view.view,
          type: view.type,
          url: view.url,
        });
        return view;
      },
      closeView: async (request, signal) => {
        const closed = await stage.closeView(request, signal);
        // Closing a view stops its recording.
        const index = this.recording.get(closed.view);
        if (index !== undefined) {
          this.recording.delete(closed.view);
          this.record({ kind: "record_stopped", by, view: closed.view, format: "rrweb", index });
        }
        this.record({
          kind: "view_closed",
          by,
          view: closed.view,
          ...(closed.reason && { reason: closed.reason }),
        });
        return closed;
      },
      expect: async (request, signal) => {
        const { condition, ...result } = await stage.expect(request, signal);
        this.record({
          kind: "expect_result",
          by,
          actor: request.actor,
          view: request.view,
          ...(request.step !== undefined && { step: request.step }),
          condition: condition ?? request.condition,
          result,
        });
        return result;
      },
      recordStart: async (request, signal) => {
        this.onRecord();
        const response = await stage.recordStart(request, signal);
        recordings("record_started", response);
        return response;
      },
      recordStop: async (request, signal) => {
        const response = await stage.recordStop(request, signal);
        recordings("record_stopped", response);
        return response;
      },
      flushArtifacts: (request, signal) => stage.flushArtifacts(request, signal),
      health: (signal) => stage.health(signal),
      events: (afterSeq, signal) => stage.events(afterSeq, signal),
    };
  }

  private record(event: Recorded): void {
    const key = echoKey(event);
    if (take(this.echoedFirst, key)) return;
    add(this.awaitingEcho, key);
    this.log(event);
  }
}

// Everything but where the copy came from: sequence, time and who is credited with the call.
function echoKey(event: UnsequencedRunEvent | RunEvent): string {
  const { by: _by, ...content } = event;
  const { seq: _seq, t: _t, ...rest } = content as typeof content & { seq?: number; t?: number };
  return canonicalJson(rest);
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
function add(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
function take(counts: Map<string, number>, key: string): boolean {
  const count = counts.get(key) ?? 0;
  if (count === 0) return false;
  if (count === 1) counts.delete(key);
  else counts.set(key, count - 1);
  return true;
}
