/// <reference lib="es2023.intl" />
import { QA_TOOL_PREFIX } from "./stream";

const dollars = new Intl.NumberFormat("en-US", {
  useGrouping: false,
  maximumFractionDigits: 6,
  roundingMode: "floor",
});

export interface ClaudeArgsOptions {
  toolMode?: "none";
  mcpConfigPath: string;
  system: string;
  model?: string;
  maxBudgetUsd?: number;
}

// ADR 0001: `--tools ""` is the only flag that removes every built-in tool; an allowlist
// alone left Grep and Glob reading files without approval.
export function claudeArgs(options: ClaudeArgsOptions): string[] {
  const maxBudgetUsd =
    options.maxBudgetUsd === undefined ? undefined : dollars.format(options.maxBudgetUsd);
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    // A truncated zero cannot express the positive remainder; keep conductor accounting exact.
    ...(maxBudgetUsd !== undefined && maxBudgetUsd !== "0"
      ? ["--max-budget-usd", maxBudgetUsd]
      : []),
    ...(options.model ? ["--model", options.model] : []),
    "--mcp-config",
    options.mcpConfigPath,
    "--strict-mcp-config",
    "--tools",
    "",
    "--allowedTools",
    options.toolMode === "none" ? "" : `${QA_TOOL_PREFIX}*`,
    "--permission-mode",
    "dontAsk",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(options.system ? ["--append-system-prompt", options.system] : []),
  ];
}
