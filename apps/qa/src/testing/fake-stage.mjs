import process from "node:process";
import console from "node:console";
import { setInterval } from "node:timers";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const config = JSON.parse(process.env.QA_STAGE_CONFIG);
delete process.env.QA_STAGE_CONFIG;
const mode = process.argv[2];
if (mode === "crash") process.exit(1);
if (mode === "stuck-startup") {
  process.kill(process.ppid, "SIGSTOP");
  writeFileSync(process.argv[3], "stopped");
  setInterval(() => {}, 1000);
} else if (mode === "timeout" || mode === "abort") setInterval(() => {}, 1000);
else {
  let descendant;
  if (mode === "stubborn" || mode === "inherited" || mode === "escaped") {
    process.on("SIGTERM", () => {});
    descendant = spawn(
      process.execPath,
      ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
      { detached: mode === "escaped", stdio: ["ignore", process.stdout, "ignore"] }
    );
  }
  const server = createServer((req, res) =>
    res.end(
      JSON.stringify(
        req.url === "/health"
          ? { status: "ready", t: 0 }
          : {
              supervisor: process.ppid,
              headed: config.headed,
              environmentCleared: !process.env.QA_STAGE_CONFIG,
              descendant: descendant?.pid,
            }
      )
    )
  );
  server.listen(0, "127.0.0.1", () =>
    console.log(`QA stage listening on http://127.0.0.1:${server.address().port}`)
  );
}
