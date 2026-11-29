import process from "node:process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const root = process.argv[2];
const config = JSON.parse(readFileSync(process.env.OPEN_QA_PI_CONFIG, "utf8"));
const record = { args: process.argv.slice(3), config, env: process.env, commands: [] };
const emit = (rec) => process.stdout.write(`${JSON.stringify(rec)}\n`);
const save = () => writeFileSync(`${root}/record.json`, JSON.stringify(record));
// The host can inspect the record as soon as it receives qa_ready.
save();
emit({
  type: "qa_ready",
  tools: config.toolMode === "none" ? [] : ["mcp__qa__read_screen", "mcp__qa__step_blocked"],
});
let hung = false;
createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line);
  record.commands.push(command);
  save();
  if (command.type === "abort") {
    if (hung) return;
    emit({ type: "agent_settled" });
    return;
  }
  if (command.type !== "prompt") return;
  const text = command.message;
  if (text === "wait" || text === "hang") {
    hung = text === "hang";
    emit({
      type: "tool_execution_start",
      toolCallId: "waiting",
      toolName: "mcp__qa__read_screen",
      args: {},
    });
    return;
  }
  if (text === "cost") emit({ type: "qa_provider_response", costUsd: 0.0001 });
  const toolName =
    text === "escape"
      ? "bash"
      : text === "blocked"
        ? "mcp__qa__step_blocked"
        : "mcp__qa__read_screen";
  emit({
    type: "tool_execution_start",
    toolCallId: "call-1",
    toolName,
    args: text === "blocked" ? { reason: "missing button" } : {},
  });
  emit({
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      delta: text === "secret" ? "fake-provider-" : "hello\u2028world",
    },
  });
  if (text === "secret")
    emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "secret fake-stage-secret" },
    });
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [],
      usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 0, cost: { total: 0 } },
    },
  });
  emit({ type: "agent_end" });
  emit({ type: "agent_settled" });
});
process.stdin.on("end", () => process.exit(0));
