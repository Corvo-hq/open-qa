import { animationFixture, measureScheduling } from "./background-probe.js";
// Run each trial in a dedicated Linux cgroup (see README).
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import type { AddressInfo } from "node:net";
import { PageViews } from "../src/page-views.js";
import { PageRecording } from "../src/page-recording.js";
import { pageConfigSchema } from "../src/page-policy.js";
import { EventLog } from "../src/event-log.js";
import { replayIndexSchema, replayEventSchema } from "@corvo/qa-engine/protocol";

const [mode, size, display] = process.argv.slice(2);
if (display !== undefined && display !== "--headed") throw new Error("Expected --headed");
if (mode !== "process" && mode !== "context") throw new Error("Expected process or context");
const count = Number(size);
if (![1, 3, 6].includes(count)) throw new Error("Expected 1, 3 or 6 views");
const cgroup = join(
  "/sys/fs/cgroup",
  readFileSync("/proc/self/cgroup", "utf8").trim().split("::")[1]!
);
const stat = (name: string) => readFileSync(join(cgroup, name), "utf8").trim();
const cpu = () => Number(stat("cpu.stat").match(/^usage_usec (\d+)/m)![1]);
const percentile = (values: number[], fraction: number) => {
  if (!values.length) throw new Error("Missing samples");
  return [...values].sort((a, b) => a - b)[Math.ceil(fraction * values.length) - 1]!;
};
const load = loadavg();
const fixture = createServer((_, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end(animationFixture);
});
await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
const config = pageConfigSchema.parse({
  target: "dev",
  allowedOrigins: [origin],
  isolation: mode,
  headed: display === "--headed",
});
const dir = await mkdtemp(join(tmpdir(), "qa-isolation-"));
const clock = { now: Date.now };
const recording = new PageRecording(dir, clock);
const pages = new PageViews(config, dir, ["alice", "bob"], undefined, recording);
const log = new EventLog(join(dir, "events.ndjson"), clock);
const ctx = { emit: log.append.bind(log), signal: new AbortController().signal };
const cpuStart = cpu(),
  start = performance.now();
let rssKiB = 0;
const sample = () => {
  let total = 0;
  for (const pid of stat("cgroup.procs").split(/\s+/)) {
    try {
      total += Number(
        readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  rssKiB = Math.max(rssKiB, total);
};
const timer = setInterval(sample, 50);
try {
  const opens: number[] = [],
    screenshots: number[] = [];
  for (let i = 0; i < count; i++) {
    const before = performance.now();
    await pages.open(
      { type: "page", actor: i < 3 ? "alice" : "bob", view: "v" + i, url: origin },
      ctx
    );
    opens.push(performance.now() - before);
  }
  await recording.drivers.recordStart({ views: "all" }, ctx);
  const rates = await Promise.all(
    pages.list().map(({ view }) => measureScheduling(pages.entry(view).page))
  );
  for (const { view } of pages.list()) {
    const before = performance.now();
    await pages.screenshot(view, { actor: pages.entry(view).info.actor });
    screenshots.push(performance.now() - before);
  }
  await recording.drivers.recordStop({ views: "all" }, ctx);
  sample();
  const cpuPercent = (cpu() - cpuStart) / (performance.now() - start) / 10;
  const latencies: number[] = [];
  for (const { view } of pages.list()) {
    const indexPath = join(dir, "views", view, "index.json");
    const index = replayIndexSchema.parse(JSON.parse(await readFile(indexPath, "utf8")));
    const viewSamples: number[] = [];
    for (const block of index.blocks) {
      const lines = gunzipSync(await readFile(join(dirname(indexPath), block.path)))
        .toString()
        .trim()
        .split("\n");
      for (const line of lines) {
        const row = replayEventSchema.parse(JSON.parse(line));
        if (row.event.type === 3 && JSON.stringify(row.event.data).includes("tick-"))
          viewSamples.push(row.t - row.event.timestamp);
      }
    }
    if (viewSamples.length < 20) throw new Error("Too few delivered rrweb mutations in " + view);
    latencies.push(...viewSamples);
  }
  console.log(
    JSON.stringify({
      mode,
      ...(config.headed && { headed: true }),
      count,
      load,
      quota: stat("cpu.max"),
      memory: stat("memory.max"),
      openP50: percentile(opens, 0.5),
      openP95: percentile(opens, 0.95),
      cpus: readFileSync("/proc/self/status", "utf8").match(/^Cpus_allowed_list:\s*(.+)$/m)![1],
      peakMiB: Number(stat("memory.peak")) / 1048576,
      rssMiB: rssKiB / 1024,
      cpuPercent,
      screenshotMs: percentile(screenshots, 0.5),
      rrwebMs: percentile(latencies, 0.95),
      rates,
    })
  );
  if (rates.some((r) => r.fps < 25 || r.meanInterval > 75))
    throw new Error("Background scheduling threshold exceeded");
} finally {
  clearInterval(timer);
  await pages.close();
  await recording.close();
  fixture.closeAllConnections();
  await new Promise<void>((resolve) => fixture.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
}
