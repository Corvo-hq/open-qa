import type { FlowSpec } from "../flow";
import type { JsonObject } from "../protocol";
import type { Lease } from "./services";
import type { StageClient } from "./stage-client";

export interface HookCall {
  hook: string;
  params?: JsonObject;
}
export interface HookProgress {
  hook: string;
  stage: string;
  status: "started" | "completed" | "skipped" | "retry" | "waiting" | "failed";
  details?: JsonObject;
}
export interface HookContext {
  progress?: (event: HookProgress) => void;
  runId: string;
  marker?: string;
  attempt: 1 | 2;
  phase: "setup" | "teardown";
  leases: Readonly<Record<string, Lease>>;
  stage: StageClient;
  vars: Readonly<JsonObject>;
  target: { url: string };
  views: Readonly<FlowSpec["views"]>;
  actors: Readonly<Record<string, FlowSpec["actors"][string] & { id: string }>>;
  // Stage view ID each user actor's view opens as: `<actor>.<view>` for a view several
  // actors declare, otherwise the view's name. HookResult.storageStates uses these keys.
  stageViews: Readonly<Record<string, Readonly<Record<string, string>>>>;
}
export interface HookResult {
  vars?: JsonObject;
  // Keyed by stage view ID (HookContext.stageViews).
  // Private control data: never include in agent input, run events or artifacts.
  storageStates?: Readonly<Record<string, JsonObject>>;
}
export interface HookRunner {
  // Setup hooks receive the run's signal and must settle soon after it aborts: teardown waits
  // for an interrupted setup hook to stop. Teardown runs during cleanup and receives no signal.
  run(call: HookCall, context: HookContext, signal?: AbortSignal): Promise<HookResult | void>;
}
