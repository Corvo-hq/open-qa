import type { ProgramRun } from "./program-flow";
import type { flowAcceptance, FlowSpec } from "./flow";
import type { ProviderReference } from "./providers";
import type { Condition } from "./protocol";

export interface CompiledStep {
  id: string;
  sourceIndex: number;
  barrier?: string;
  actor: string;
  after: string[];
  do?: string;
  run?: string;
  expect: Condition[];
  judge?: string;
  save: Record<string, string>;
  level: "semantic" | "pixel" | "hybrid";
  within?: string;
  waitFor?: string | Condition;
  stepHash: string;
}

export interface ExecutionLane {
  actor: string;
  kind: "user" | "system";
  spec: FlowSpec["actors"][string];
  views: string[];
  steps: CompiledStep[];
  /** Conditions bound to this lane; always populated by compile. Optional for legacy plans. */
  expectAlways?: Condition[];
}

export interface ExecutionBarrier {
  id: string;
  actors: string[];
  after: string[];
}

export interface ExecutionPlan {
  run?: ProgramRun;
  key: string;
  name: string;
  story: string;
  version: number;
  covers?: FlowSpec["covers"];
  traceability?: FlowSpec["traceability"];
  acceptance?: FlowSpec[typeof flowAcceptance];
  prod: FlowSpec["prod"];
  tier?: FlowSpec["tier"];
  heal?: FlowSpec["heal"];
  tags: string[];
  lease?: string;
  budget?: FlowSpec["budget"];
  record: NonNullable<FlowSpec["record"]>;
  views: FlowSpec["views"];
  providers?: readonly ProviderReference[];
  lanes: ExecutionLane[];
  barriers: ExecutionBarrier[];
  expectations: { step: string; conditions: Condition[]; judge?: string }[];
  /** Unbound flow-level conditions; execution uses lane.expectAlways from compile. */
  expectAlways: Condition[];
  hooks: { setup: NonNullable<FlowSpec["setup"]>; teardown: NonNullable<FlowSpec["teardown"]> };
}
