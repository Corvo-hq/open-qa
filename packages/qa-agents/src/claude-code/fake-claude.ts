// A stand-in `claude` for tests: replays synthetic stream-json one turn per user message.
// Run with node (type stripping): fake-claude.ts <scenario.json> <record.json> ...claude args.
// A turn that contains a control_response pauses before it until the adapter interrupts.
import { spawn } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

export interface FakeScenario {
  turns: Array<{ lines: string[]; exit?: { code: number; stderr: string } }>;
  help?: "supported" | "unsupported" | "error" | "hang";
  ignoreInterrupt?: boolean;
  // Survives stdin closing and SIGTERM, so only SIGKILL ends it.
  stubborn?: boolean;
  // Starts a grandchild that never exits, like a stdio MCP server would; "holds-stdout" makes
  // it inherit stdout and ignore SIGTERM, so stdout stays open after this process exits.
  grandchild?: boolean | "holds-stdout";
}
export interface FakeRecord {
  args: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  cwdEntries: string[];
  mcpConfig: unknown;
  pid: number;
  grandchildPid?: number;
  stdin: unknown[];
}

const [scenarioPath, recordPath, ...args] = process.argv.slice(2);
const scenario = JSON.parse(readFileSync(scenarioPath!, "utf8")) as FakeScenario;
if (args.includes("--help")) {
  appendFileSync(`${recordPath}.help-count`, "1");
  writeFileSync(`${recordPath}.help`, JSON.stringify({ args, env: process.env, pid: process.pid }));
  if (scenario.help === "hang")
    await new Promise(() => {
      setInterval(() => {}, 1e9);
    });
  process.stdout.write(
    scenario.help === "unsupported"
      ? "Usage: claude -p\n"
      : "  --max-budget-usd <amount> Maximum dollar amount to spend on API calls (only works with --print)\n"
  );
  process.exit(scenario.help === "error" ? 1 : 0);
}
const mcpConfigPath = args[args.indexOf("--mcp-config") + 1];
const record: FakeRecord = {
  args,
  env: { ...process.env },
  cwd: process.cwd(),
  cwdEntries: readdirSync(process.cwd()),
  mcpConfig: mcpConfigPath ? JSON.parse(readFileSync(mcpConfigPath, "utf8")) : undefined,
  pid: process.pid,
  stdin: [],
};
if (scenario.grandchild) {
  const holds = scenario.grandchild === "holds-stdout";
  const child = spawn(
    process.execPath,
    ["-e", `${holds ? 'process.on("SIGTERM", () => {}); ' : ""}setInterval(() => {}, 1e9)`],
    { stdio: holds ? ["ignore", "inherit", "ignore"] : "ignore" }
  );
  record.grandchildPid = child.pid;
}
const save = () => writeFileSync(recordPath!, JSON.stringify(record));
save();
if (scenario.stubborn) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1e9);
}

let turn = 0;
let paused: { rest: string[] } | undefined;
const emit = (line: string) => process.stdout.write(`${line}\n`);
function play(lines: string[]): void {
  const pause = lines.findIndex((line) => JSON.parse(line).type === "control_response");
  if (pause < 0) return lines.forEach(emit);
  lines.slice(0, pause).forEach(emit);
  paused = { rest: lines.slice(pause) };
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line) as { type: string; request_id?: string };
  record.stdin.push(message);
  save();
  if (message.type === "user") {
    const next = scenario.turns[turn++];
    if (!next) throw new Error(`fake claude has no turn ${turn}`);
    if (next.exit) {
      process.stderr.write(next.exit.stderr);
      process.exit(next.exit.code);
    }
    play(next.lines);
  }
  if (message.type === "control_request" && paused && !scenario.ignoreInterrupt) {
    const [response, ...rest] = paused.rest;
    paused = undefined;
    const parsed = JSON.parse(response!);
    parsed.response.request_id = message.request_id;
    emit(JSON.stringify(parsed));
    rest.forEach(emit);
  }
});
process.stdin.on("end", () => {
  if (!scenario.stubborn) process.exit(0);
});
