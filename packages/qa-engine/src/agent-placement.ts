import type { Placement } from "./ports/executor";

export type AgentPlacement = "host" | "stage";
export function selectAgentPlacement(input: {
  stage: Placement;
  origin: "cli" | "server";
  requested?: AgentPlacement;
  modelAccess: "login" | "env";
}): AgentPlacement {
  if (input.origin === "server" && (input.stage !== "e2b" || input.requested === "host"))
    throw new Error("QA server runs require the stage and agent in E2B");
  const placement = input.requested ?? (input.origin === "server" ? "stage" : "host");
  if (placement === "stage" && input.stage !== "e2b")
    throw new Error("--agent-at stage requires --executor e2b");
  if (placement === "stage" && input.modelAccess === "login")
    throw new Error(
      "--agent-at stage cannot use --model-access login; use env credentials or keep --agent-at host"
    );
  return placement;
}
