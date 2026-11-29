import process from "node:process";
import { createInterface } from "node:readline";

// Honor pipe backpressure so the fixture fills the session queue rather than failing EAGAIN.
const emit = (record) =>
  new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(record)}\n`, (error) =>
      error ? reject(error) : resolve()
    );
  });
await emit({ type: "qa_ready", tools: ["mcp__qa__read_screen"] });
createInterface({ input: process.stdin })
  .on("line", async (line) => {
    const command = JSON.parse(line);
    if (command.type === "exit") process.exit(0);
    if (command.type !== "prompt") return;
    const count = Number(process.argv[2]);
    const padding = process.argv[3] === "bytes" ? "x".repeat(4096) : "";
    for (let i = 0; i < count; i++)
      await emit({
        type: "tool_execution_start",
        toolCallId: String(i),
        toolName: "mcp__qa__read_screen",
        args: { padding },
      });
    await emit({ type: "flood_ready" });
  })
  .on("close", () => process.exit(0));
