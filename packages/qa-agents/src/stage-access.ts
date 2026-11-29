import type { ModelAccess } from "@corvo/qa-engine";

// Choose one credential family; an inventory or host subscription is never copied wholesale.
export function stageModelAccess(
  runtime: string,
  access: ModelAccess
): ModelAccess & { mode: "env" } {
  if (access.mode !== "env")
    throw new Error(
      "Stage agents require explicit model credentials; subscription login stays on the host"
    );
  if (runtime === "pi" && (access.env.CLAUDE_CODE_OAUTH_TOKEN || access.env.ANTHROPIC_AUTH_TOKEN))
    throw new Error("Pi requires API keys; subscription login is unsupported");
  const families =
    runtime === "claude-code"
      ? [
          ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"],
          ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"],
          ["CLAUDE_CODE_OAUTH_TOKEN"],
        ]
      : runtime === "pi"
        ? [["OPENAI_API_KEY", "OPENAI_BASE_URL"], ["ANTHROPIC_API_KEY"]]
        : undefined;
  if (!families)
    throw new Error("Unsupported stage model runtime; Codex subscription login stays on the host");
  const selected = families.find(([credential]) => !!access.env[credential]);
  if (!selected) throw new Error("Missing model credentials for stage agent");
  return {
    mode: "env",
    env: Object.fromEntries(
      selected.flatMap((key) => (access.env[key] ? [[key, access.env[key]]] : []))
    ),
  };
}
