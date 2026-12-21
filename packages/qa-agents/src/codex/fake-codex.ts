import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface Scenario {
  turns: {
    lines: object[];
    rollout?: object[];
    hang?: boolean;
    stderr?: string;
    exitCode?: number;
    descendant?: boolean;
  }[];
}
export interface RecordFile {
  calls: {
    args: string[];
    env: NodeJS.ProcessEnv;
    cwd: string;
    config: string;
    catalog: unknown;
    auth: unknown;
    pid: number;
    supervisor: number;
    threadStart?: Record<string, unknown>;
    images?: { path: string; data: string; mode: number }[];
    descendant?: number;
  }[];
}
const [scenarioPath, recordPath, ...args] = process.argv.slice(2) as [string, string, ...string[]];
if (args.includes("--bundled")) {
  console.log(
    JSON.stringify({
      models: [{ slug: "gpt-5.6-sol", shell_type: "shell_command", tool_mode: "code" }],
    })
  );
} else {
  const scenario = JSON.parse(readFileSync(scenarioPath, "utf8")) as Scenario;
  const records: RecordFile = (() => {
    try {
      return JSON.parse(readFileSync(recordPath, "utf8")) as RecordFile;
    } catch {
      return { calls: [] };
    }
  })();
  const index = records.calls.length;
  const turn = scenario.turns[index] ?? { lines: [] };
  const home = process.env.CODEX_HOME!;
  const record: RecordFile["calls"][number] = {
    args,
    env: process.env,
    cwd: process.cwd(),
    config: readFileSync(join(home, "config.toml"), "utf8"),
    catalog: JSON.parse(readFileSync(join(home, "qa-model-catalog.json"), "utf8")),
    auth: existsSync(join(home, "auth.json"))
      ? JSON.parse(readFileSync(join(home, "auth.json"), "utf8"))
      : null,
    pid: process.pid,
    supervisor: process.ppid,
  };
  const paths = args.flatMap((arg, i) => (arg === "--image" ? [args[i + 1]!] : []));
  if (paths.length)
    record.images = paths.map((path) => ({
      path,
      data: readFileSync(path).toString("base64"),
      mode: statSync(path).mode & 0o777,
    }));
  if (turn.descendant) {
    const child = spawn(
      process.execPath,
      ["-e", 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],
      { stdio: "inherit" }
    );
    record.descendant = child.pid;
    child.unref();
  }
  records.calls.push(record);
  writeFileSync(recordPath, JSON.stringify(records));
  if (args[0] === "app-server") {
    const lines = createInterface({ input: process.stdin });
    const send = (row: object) => console.log(JSON.stringify(row));
    lines.on("line", (line) => {
      const row = JSON.parse(line);
      if (row.method === "initialize") send({ id: row.id, result: {} });
      if (row.method === "thread/start") {
        record.threadStart = row.params;
        writeFileSync(recordPath, JSON.stringify(records));
        send({ id: row.id, result: { thread: { id: "fake-ephemeral" } } });
      }
      if (row.method !== "turn/start") return;
      record.images = row.params.input
        .filter((part: { type: string }) => part.type === "localImage")
        .map((part: { path: string }) => ({
          path: part.path,
          data: readFileSync(part.path).toString("base64"),
          mode: statSync(part.path).mode & 0o777,
        }));
      writeFileSync(recordPath, JSON.stringify(records));
      send({ id: row.id, result: {} });
      for (const event of turn.lines as {
        type: string;
        item?: { type: string; text: string };
        usage?: unknown;
      }[]) {
        if (event.type === "item.completed" && event.item?.type === "agent_message")
          send({
            method: "rawResponseItem/completed",
            params: {
              item: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: event.item.text }],
              },
            },
          });
        if (event.type === "turn.completed") {
          send({ method: "rawResponse/completed", params: {} });
          send({ method: "turn/completed", params: { turn: { status: "completed" } } });
        }
      }
      if (turn.hang) {
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
      } else process.exit(turn.exitCode ?? 0);
    });
  } else {
    mkdirSync(join(home, "sessions"), { recursive: true });
    writeFileSync(
      join(home, "sessions", `turn-${index}.jsonl`),
      (turn.rollout ?? [{ type: "session_meta", payload: { id: "fake-thread" } }])
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n"
    );
    if (turn.stderr) process.stderr.write(turn.stderr);
    // A prompt is sent on stdin by the actual SDK, just as for the real CLI.
    process.stdin.resume();
    process.stdin.on("end", () => {
      for (const line of turn.lines) console.log(JSON.stringify(line));
      if (turn.hang) {
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
      } else process.exitCode = turn.exitCode ?? 0;
    });
  }
}
