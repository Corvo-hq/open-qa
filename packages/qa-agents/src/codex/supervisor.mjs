// The SDK owns the stream; this wrapper bounds cleanup of its CLI's entire process group.
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const wrapper = process.argv[1];
const config = JSON.parse(readFileSync(`${wrapper}.json`, "utf8"));
const marker = `${wrapper}.running`;
let child;
let stopping = false;
function signalGroup(signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}
async function stop(code, cancel = false, dispose = false) {
  if (stopping) return;
  stopping = true;
  clearInterval(parentWatch);
  if (cancel) {
    signalGroup("SIGTERM");
    await delay(config.graceMs);
  }
  signalGroup("SIGKILL");
  await Promise.race([closed, delay(config.graceMs)]);
  child?.stdout?.destroy();
  child?.stderr?.destroy();
  // The conductor removes the marker after observing that this process exited.
  if (dispose) rmSync(config.root, { recursive: true, force: true });
  process.exit(code);
}
process.on("SIGTERM", () => void stop(143, true));
process.on("SIGINT", () => void stop(130, true));
const parentWatch = setInterval(() => {
  try {
    process.kill(config.parentPid, 0);
  } catch {
    void stop(143, true, true);
  }
}, 250);
writeFileSync(marker, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
child = spawn(config.command, process.argv.slice(2), {
  cwd: config.cwd,
  env: process.env,
  detached: true,
  stdio: "pipe",
});
writeFileSync(marker, JSON.stringify({ pid: process.pid, childPid: child.pid }), { mode: 0o600 });
const closed = new Promise((resolve) => child.once("close", resolve));
child.stdin.on("error", () => {});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.once("error", () => {
  process.stderr.write("Could not start the pinned Codex CLI\n");
  void stop(1);
});
child.once("exit", (code) => void stop(code ?? 1));
