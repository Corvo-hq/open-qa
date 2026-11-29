import process from "node:process";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

// The IPC pipe closes even if the conductor dies before it can run cleanup.
const command = JSON.parse(process.argv[2]);
const graceMs = Number(process.argv[3]);
const shutdownTimeoutMs = Number(process.argv[4]);
const directory = process.cwd();
const stage = spawn(command[0], command.slice(1), {
  cwd: directory,
  env: { ...process.env },
  detached: true,
  stdio: ["ignore", "pipe", "inherit"],
});
delete process.env.QA_STAGE_CONFIG;
stage.once("spawn", () => {
  if (process.connected) process.send({ type: "spawned", pid: stage.pid }, () => {});
});
let closed = false;
let resolveClosed;
const stageClosed = new Promise((resolve) => {
  resolveClosed = resolve;
});
let cleanup;
function kill(signal) {
  if (!stage.pid) return;
  try {
    process.kill(-stage.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
function stop() {
  return (cleanup ??= (async () => {
    kill("SIGTERM");
    if (!closed) await Promise.race([stageClosed, delay(graceMs)]);
    // The leader can exit while a browser or another descendant is still alive.
    kill("SIGKILL");
    try {
      await Promise.race([
        stageClosed,
        delay(shutdownTimeoutMs).then(() => {
          throw new Error("Stage process pipes did not close");
        }),
      ]);
    } finally {
      stage.stdout.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  })().then(
    () => process.exit(0),
    () => process.exit(1)
  ));
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    void stop();
  });
process.once("disconnect", () => {
  void stop();
});
process.on("message", (message) => {
  if (message?.type === "stop") void stop();
});
stage.once("error", () => {
  void stop();
});
stage.once("exit", () => {
  void stop();
});
stage.once("close", () => {
  closed = true;
  resolveClosed();
  void stop();
});
let output = "";
let announced = false;
stage.stdout.on("data", (chunk) => {
  if (announced) return;
  output += chunk.toString();
  let end;
  while ((end = output.indexOf("\n")) >= 0) {
    const line = output.slice(0, end).trim();
    output = output.slice(end + 1);
    const match = /^QA stage listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line);
    if (match && process.connected) {
      announced = true;
      process.send({ endpoint: match[1], pid: stage.pid }, () => {});
      break;
    }
  }
  if (output.length > 65536) output = "";
});
