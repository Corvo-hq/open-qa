/**
 * Measures how far Studio's chapter ticks are from the recorded page changes they belong to.
 *
 * Each step makes its page change the moment the step starts, so the tick and the change should
 * show at the same time. The browser, stage, recording, conductor and Studio's own reader are
 * real; a scripted agent replaces the model, so nothing leaves loopback and nothing is billed.
 * `remote` starts the stage late and puts a slow connection in front of it, like a sandbox does.
 *
 *   cd apps/qa
 *   pnpm exec tsx --tsconfig ../qa-studio/tsconfig.json testbed/chapter-clock.ts <new directory> [local|remote] [seconds between steps]
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compile, runFlow, type AgentRuntime, type Executor } from "@corvo/qa-engine";
import { FileRunReader, ReplayReader } from "@corvo/qa-inspect/server";
import { runTime } from "@corvo/qa-replay";
import { FileRunStore } from "../src/adapters/file-run-store";
import { loadFlowDocuments } from "../src/flow-loader";
import { HttpStageClient } from "../src/http-stage-client";
import { LocalHostExecutor } from "../src/local-host-executor";

const [, , directory, mode = "local", pause = "1"] = process.argv;
if (!directory || !["local", "remote"].includes(mode) || !(Number(pause) >= 0))
  throw new Error("Usage: chapter-clock.ts <new directory> [local|remote] [seconds between steps]");
const root = resolve(directory);

// The page shows a step's name as soon as the server hears that the step started.
const actors = ["visitor", "organizer"];
const steps = actors.flatMap((actor) => [1, 2, 3].map((n) => ({ actor, id: `${actor}-${n}` })));
const page = (actor: string) => `<!doctype html><html lang="en"><meta charset="utf-8">
<title>${actor}</title><h1>Waiting</h1><script>
new EventSource("/live?actor=${actor}").onmessage = (e) => { document.querySelector("h1").textContent = e.data; };
</script></html>`;
const live = new Map<string, ServerResponse>();
const app = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname === "/live") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    response.flushHeaders();
    live.set(url.searchParams.get("actor")!, response);
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(page(url.pathname.slice(1)));
});
await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

const runtime: AgentRuntime = {
  id: "scripted",
  async start({ actor, mcp }) {
    const name = actors.find((a) => actor.endsWith(a))!;
    const own = steps.filter((step) => step.actor === name);
    let turn = 0;
    return {
      async *turn() {
        live.get(name)!.write(`data: ${own[turn++]!.id}\n\n`);
        await delay(Number(pause) * 1000);
        // Real steps act, and actions are what Studio aligned older runs with.
        const response = await fetch(mcp.url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${mcp.token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: turn,
            method: "tools/call",
            params: { name: "view_snapshot", arguments: { view: name } },
          }),
        });
        await response.text();
        if (!response.ok) throw new Error("Measurement action failed");
        await delay(500);
        yield { kind: "tool_call" as const, id: `t${turn}`, tool: "view_snapshot", args: {} };
        yield { kind: "usage" as const, inputTokens: 0, outputTokens: 0 };
        yield { kind: "turn_end" as const, reason: "done" as const };
      },
      close: async () => {},
    };
  },
};

/** A stage that boots 2.5 s late behind a connection that takes 30 ms there and 20 ms back. */
function remoteExecutor(inner: Executor): Executor {
  return {
    ...inner,
    async provision(request, signal) {
      await delay(2500);
      const handle = await inner.provision(request, signal);
      const target = Number(new URL(handle.endpoint).port);
      const proxy = net.createServer((client) => {
        const stage = net.connect(target, "127.0.0.1");
        for (const [from, to, ms] of [
          [client, stage, 30],
          [stage, client, 20],
        ] as const) {
          let sent = Promise.resolve();
          from.on("data", (chunk) => {
            const wait = delay(ms);
            sent = sent.then(() => wait).then(() => void to.write(chunk));
          });
          from.on("close", () => void sent.then(() => to.destroy()));
          from.on("error", () => to.destroy());
        }
      });
      await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
      const dispose = async () => {
        proxy.close();
        await handle.asyncDispose();
      };
      return {
        ...handle,
        endpoint: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
        asyncDispose: dispose,
        [Symbol.asyncDispose]: dispose,
      };
    },
  };
}

await mkdir(root, { mode: 0o700 });
await writeFile(join(root, "config.yaml"), "projectId: synthetic-chapter-clock\ntimeZone: UTC\n");
await writeFile(
  join(root, "chapter-clock.flow.yaml"),
  `key: testbed.chapter-clock
name: Chapter clock
story: Two actors' pages change the moment each of their steps starts.
tier: T1
prod: never
record: [rrweb]
actors:
${actors.map((a) => `  ${a}: { views: [${a}] }`).join("\n")}
views:
${actors.map((a) => `  ${a}: { surface: web, start: /${a} }`).join("\n")}
steps:
${steps
  .map(
    ({ actor, id }) => `  - id: ${id}
    actor: ${actor}
${id.endsWith("-1") ? "" : `    after: ${actor}-${Number(id.at(-1)) - 1}\n`}    do: Watch the page.
    expect: [{ web.visible: { view: ${actor}, text: "${id}" } }]`
  )
  .join("\n")}
`
);

try {
  const [document] = await loadFlowDocuments(root);
  const local = new LocalHostExecutor({
    page: {
      target: "dev",
      allowedOrigins: [origin],
      permissions: Object.fromEntries(actors.map((a) => [a, ["view_snapshot"]])),
    },
  });
  const { runId, verdict } = await runFlow(compile(document!.flow), {
    runtime,
    executor: mode === "remote" ? remoteExecutor(local) : local,
    connectStage: (handle) => new HttpStageClient(handle),
    store: new FileRunStore(root),
    placement: "local-host",
    leases: {
      acquire: () => Promise.reject(new Error("No leases needed")),
      release: async () => {},
    },
    hooks: { run: async () => undefined },
    clock: { now: () => Date.now(), monotonic: () => performance.now() },
    ids: { next: () => randomUUID() },
    target: { url: origin },
    brief: { qaMd: "Synthetic clock measurement." },
    artifacts: (id) => ({ type: "directory", path: join(root, "runs", id, "stage") }),
    retries: 0,
  });

  const { run, projection } = await new FileRunReader(root).readRun(runId);
  const replay = new ReplayReader(root, `runs/${runId}/stage/`);
  // Studio is not a dependency; its path aliases come from --tsconfig.
  const studio = "../../qa-studio/src/run-adapter.ts";
  const { RunAdapter } = await import(studio);
  const adapter = new RunAdapter(root, "synthetic-chapter-clock");
  const context = { principal: "local-owner", projectId: "synthetic-chapter-clock" };
  const detail = await adapter.detail(context, runId);
  const rows = [];
  for (const { view, actor } of detail.data.recordings) {
    const { offset } = await adapter.replay(context, runId, "index", new URLSearchParams({ view }));
    const { index, view: recorded } = await replay.index(view);
    const events = [];
    for (const block of index.blocks) events.push(...(await replay.block(view, block.path)));
    for (const { id } of steps.filter((step) => step.actor === actor)) {
      const tick = detail.data.steps.find((s: { id: string }) => s.id === id).seek;
      const change = events.find(
        (row) => row.event.type === 3 && JSON.stringify(row.event.data).includes(`"${id}"`)
      )!;
      const at = (offset: number) =>
        runTime({ index, blocks: {}, offset, viewport: recorded.viewport }, change);
      // Browser and conductor read the same wall clock here, so this is when it really happened.
      const real = change.event.timestamp - run.startedAt;
      rows.push({
        step: id,
        "conductor step_started": tick,
        "stage received change": change.t,
        "recording change (stage time)": at(0),
        "real change (run time)": real,
        "true stage offset": real - at(0),
        "Studio offset": offset,
        "Studio shows change": at(offset),
        "gap tick to change": at(offset) - tick,
        "real gap": real - tick,
      });
    }
  }
  console.log(`${mode}: ${verdict}, ${projection.events.length} events`);
  console.table(rows);
  if (verdict !== "passed" || rows.length !== steps.length)
    throw new Error("The run did not finish");
  // Every tick within 100 ms of its change, beyond what the change itself took.
  const off = rows.filter((row) => Math.abs(row["gap tick to change"] - row["real gap"]) >= 100);
  if (off.length) throw new Error(`Not aligned: ${off.map((row) => row.step).join(", ")}`);
} finally {
  for (const response of live.values()) response.end();
  app.closeAllConnections();
  app.close();
}
