import type { JsonObject, ModelAccess, ToolResult, Usage, UsageModel } from "../protocol";

export type AgentEvent =
  | { kind: "text"; text: string }
  | {
      kind: "tool_call";
      id: string;
      tool: string;
      args: JsonObject;
      result?: ToolResult;
      // False only when the runtime explicitly confirms the proposal was not executed.
      executed?: false;
    }
  | ({ kind: "usage" } & Usage)
  | { kind: "turn_end"; reason: "done" | "blocked" | "budget" | "error"; message?: string };
export interface AgentStartOptions {
  actor: string;
  toolMode?: "none";
  mcp: { url: string; token: string };
  system: string;
  access?: ModelAccess;
  model?: string;
  // Remaining metered dollars at session start; an optional runtime hint, not a hard cap.
  maxBudgetUsd?: number;
}
export interface AgentRuntime {
  id: string;
  start(options: AgentStartOptions, signal?: AbortSignal): Promise<AgentSession>;
}
export interface AgentSession {
  readonly model?: UsageModel;
  // Each turn ends with one turn_end and reports usage, including cancellation.
  turn(
    instruction: string,
    signal?: AbortSignal,
    images?: readonly AgentImage[]
  ): AsyncIterable<AgentEvent>;
  // Idempotent; interrupts active work and prevents subsequent turns.
  close(): Promise<void>;
}
export interface AgentImage {
  data: string;
  mimeType: "image/jpeg";
}
export interface CredentialRequest {
  purpose?: "judge" | "reviewer" | "classifier" | "draft";
  runtime: string;
  actor: string;
  access?: ModelAccess;
}
export interface CredentialResolver {
  resolve(request: CredentialRequest): Promise<ModelAccess>;
}
