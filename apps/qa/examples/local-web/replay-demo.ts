/**
 * A local run for trying the Studio replay: two actors, two browser views, typed text, a password
 * field, a select, scrolling, keyboard input without coordinates, agent narration, thinking pauses,
 * a console error and an HTTP 500. The browser, stage, recording and conductor are real; a scripted
 * agent replaces the model, so nothing leaves loopback and nothing is billed.
 *
 *   pnpm --filter @corvo/qa exec tsx examples/local-web/replay-demo.ts "$HOME/.cache/open-qa-replay"
 *   pnpm qa studio --root "$HOME/.cache/open-qa-replay"
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { compile, runFlow, type AgentEvent, type AgentRuntime } from "@corvo/qa-engine";
import { ScriptedSession } from "@corvo/qa-engine/testing";
import { toolResultSchema, type JsonObject, type ToolResult } from "@corvo/qa-engine/protocol";
import { z } from "zod";
import { FileRunStore } from "../../src/adapters/file-run-store";
import { loadFlowDocuments } from "../../src/flow-loader";
import { HttpStageClient } from "../../src/http-stage-client";
import { LocalHostExecutor } from "../../src/local-host-executor";
import { generateReport } from "../../src/report/generate";

const style = `body{font:17px/1.5 system-ui;margin:0;background:#f3f5f9;color:#1b2333}
header{padding:18px 32px;background:#1b2333;color:#fff;display:flex;justify-content:space-between}
main{max-width:760px;margin:24px auto;padding:28px;background:#fff;border-radius:16px;box-shadow:0 2px 10px #0001}
label{display:block;margin:14px 0 4px;font-weight:600}input,select,textarea{font:inherit;padding:9px 12px;width:100%;box-sizing:border-box;border:1px solid #b8c0cc;border-radius:8px}
button{font:inherit;padding:10px 20px;border:0;border-radius:8px;background:#2f6bff;color:#fff;margin-top:18px}
.note{color:#596377}.done{padding:14px;border-radius:10px;background:#e3f6e8;color:#14532d;font-weight:600}
section.more{margin-top:32px}section.more p{margin:0 0 14px}table{width:100%;border-collapse:collapse}td,th{padding:10px;border-bottom:1px solid #e2e6ee;text-align:left}`;
const booking = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Paper boat workshop</title><style>${style}</style>
<header><strong>Paper boat workshop</strong><span>Synthetic local example</span></header>
<main><h1>Book a practice seat</h1><p class="note">All people and events on this page are invented.</p>
<form id="book" onsubmit="return false">
<label for="name">Name</label><input id="name" autocomplete="off">
<label for="email">Email</label><input id="email" type="email" autocomplete="off">
<label for="password">Practice password</label><input id="password" type="password" autocomplete="off">
<label for="city">City</label><select id="city"><option>Taipei</option><option>Tainan</option><option>Kaohsiung</option></select>
<label for="notes">Notes</label><textarea id="notes" rows="2"></textarea>
<section class="more"><h2>Before you come</h2>${Array.from({ length: 8 }, (_, i) => `<p>Practice tip ${i + 1}: fold along the dotted line and keep the hull dry.</p>`).join("")}</section>
<button id="reserve" type="button">Reserve a seat</button></form><p id="status" role="status"></p></main>
<script>
document.getElementById("reserve").addEventListener("click", () => {
  const status = document.getElementById("status");
  status.textContent = "Saving…";
  fetch("/api/seat-map").catch(() => {});
  console.error("Seat map failed to load");
  setTimeout(() => { status.className = "done"; status.textContent = "Reservation confirmed for " + document.getElementById("name").value; fetch("/api/book", {method: "POST"}); }, 600);
});
</script></html>`;
const admin = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Organizer</title><style>${style}</style>
<header><strong>Organizer dashboard</strong><span>Synthetic local example</span></header>
<main><h1>Reservations</h1><button id="refresh" type="button">Refresh list</button>
<table><thead><tr><th>Name</th><th>City</th></tr></thead><tbody id="rows"><tr><td>Rowan Example</td><td>Tainan</td></tr></tbody></table></main>
<script>
document.getElementById("refresh").addEventListener("click", async () => {
  const { booked } = await (await fetch("/api/book")).json();
  if (booked) document.getElementById("rows").insertAdjacentHTML("beforeend", "<tr><td>Avery Example</td><td>Kaohsiung</td></tr>");
});
</script></html>`;

async function startApp() {
  let booked = false;
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path === "/api/seat-map") return void response.writeHead(500).end("Unavailable");
    if (path === "/api/book") {
      if (request.method === "POST") booked = true;
      response.writeHead(200, { "content-type": "application/json" });
      return void response.end(JSON.stringify({ booked }));
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    });
    response.end(path === "/admin" ? admin : booking);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const flow = `key: local-web.replay-demo
name: Synthetic replay demo
story: A visitor books a practice seat while the organizer checks the reservation list.
tier: T1
prod: never
record: [rrweb]
actors:
  visitor: { views: [page] }
  organizer: { views: [admin] }
views:
  page: { surface: web, start: / }
  admin: { surface: web, start: /admin }
steps:
  - id: details
    actor: visitor
    do: Fill in the booking form for Avery Example.
    expect: [{ web.visible: { view: page, text: "Book a practice seat" } }]
  - id: reserve
    actor: visitor
    after: details
    do: Reserve the seat.
    expect: [{ web.visible: { view: page, text: "Reservation confirmed for Avery Example" } }]
  - id: check
    actor: organizer
    after: reserve
    do: Check that the new reservation is listed.
    expect: [{ web.visible: { view: admin, text: "Avery Example" } }]
`;

const envelopeSchema = z.object({
  result: z.object({
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  }),
});
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
const say = (text: string): AgentEvent => ({ kind: "text", text });
let calls = 0;
// `ref: "@Label"` is resolved from a fresh snapshot; `think` pauses like a model would.
const act = (tool: string, args: JsonObject, think = 0): AgentEvent => ({
  kind: "tool_call",
  id: `demo-${++calls}`,
  tool,
  args: { ...args, ...(think ? { think } : {}) },
});
const scripts: Record<string, AgentEvent[][]> = {
  visitor: [
    [
      say("I'll fill in the booking form, starting with the name."),
      act("web_fill", { view: "page", ref: "@Name", value: "Avery Example" }, 2500),
      act("web_fill", { view: "page", ref: "@Email", value: "avery@example.test" }, 900),
      say("The practice password field must never show its value in the replay."),
      act("web_fill", { view: "page", ref: "@Practice password", value: "synthetic-only" }, 1500),
      act("web_select", { view: "page", ref: "@City", values: ["Kaohsiung"] }, 1200),
      act("web_click", { view: "page", ref: "@Notes" }, 800),
      act("screen_type", { view: "page", text: "Window seat, please" }, 600),
      { kind: "turn_end", reason: "done" },
    ],
    [
      say("Everything is filled in. I'll look over the tips, then reserve the seat."),
      act("web_scroll", { view: "page", deltaY: 600 }, 7000),
      act("web_click", { view: "page", ref: "@Reserve a seat" }, 1800),
      act("web_wait_for", { view: "page", text: "Reservation confirmed for Avery Example" }, 200),
      { kind: "turn_end", reason: "done" },
    ],
  ],
  organizer: [
    [
      say("I'll refresh the organizer list to see the new reservation."),
      act("web_click", { view: "admin", ref: "@Refresh list" }, 2000),
      act("web_wait_for", { view: "admin", text: "Avery Example" }, 300),
      { kind: "turn_end", reason: "done" },
    ],
  ],
};

function scriptedRuntime(): AgentRuntime {
  return {
    id: "scripted",
    async start({ mcp, actor }) {
      const role = actor.split(".").at(-1) ?? actor;
      let id = 0;
      const request = async (tool: string, args: JsonObject, signal?: AbortSignal) => {
        const response = await fetch(mcp.url, {
          method: "POST",
          signal,
          headers: {
            authorization: `Bearer ${mcp.token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++id,
            method: "tools/call",
            params: { name: tool, arguments: args },
          }),
        });
        if (!response.ok) throw new Error("Demo actor MCP request failed");
        const envelope = envelopeSchema.parse(await response.json());
        const text = envelope.result.content.find((item) => item.type === "text")?.text;
        return toolResultSchema.parse(JSON.parse(text ?? "null"));
      };
      return new ScriptedSession(scripts[role] ?? [], async (call, signal): Promise<ToolResult> => {
        const { think, ...args } = call.args as JsonObject & { think?: number };
        if (think) await sleep(think, signal);
        if (typeof args.ref === "string" && args.ref.startsWith("@")) {
          const label = args.ref.slice(1);
          const snapshot = await request("view_snapshot", { view: args.view as string }, signal);
          const text = snapshot.ok
            ? String(snapshot.data.snapshot ?? snapshot.data.text ?? "")
            : "";
          const line = text
            .split("\n")
            .find((l) => l.includes(`"${label}"`) && l.includes("[ref="));
          const ref = line?.match(/\[ref=([^\]]+)\]/)?.[1];
          if (!ref) throw new Error(`Demo target not found: ${label}`);
          args.ref = ref;
        }
        const result = await request(call.tool, args, signal);
        if (!result.ok) throw new Error(`Demo action failed: ${call.tool}`);
        return result;
      });
    },
  };
}

if (!process.argv[2]) throw new Error("Provide a new output directory");
const root = resolve(process.argv[2]);
await mkdir(root, { mode: 0o700 });
await writeFile(join(root, "config.yaml"), "projectId: synthetic-replay-demo\ntimeZone: UTC\n");
await writeFile(join(root, "replay-demo.flow.yaml"), flow);
const app = await startApp();
try {
  const [document] = await loadFlowDocuments(root);
  const tools = [
    "view_snapshot",
    "web_fill",
    "web_click",
    "web_select",
    "web_scroll",
    "web_wait_for",
    "screen_type",
  ];
  const result = await runFlow(compile(document!.flow), {
    runtime: scriptedRuntime(),
    executor: new LocalHostExecutor({
      page: {
        target: "dev",
        allowedOrigins: [app.url],
        permissions: { visitor: tools, organizer: tools },
      },
    }),
    connectStage: (handle) => new HttpStageClient(handle),
    store: new FileRunStore(root),
    placement: "local-host",
    leases: {
      acquire: async () => {
        throw new Error("This demo needs no account leases");
      },
      release: async () => {},
    },
    hooks: { run: async () => undefined },
    clock: { now: () => Date.now(), monotonic: () => performance.now() },
    ids: { next: () => randomUUID() },
    target: { url: app.url },
    brief: { qaMd: "Synthetic local replay demo. No models, accounts or external services." },
    artifacts: (id) => ({ type: "directory", path: join(root, "runs", id, "stage") }),
    retries: 0,
    stepTimeoutMs: 60000,
  });
  process.stdout.write(
    `${result.runId} ${result.verdict}: ${await generateReport(root, result.runId)}\n`
  );
} finally {
  await app.close();
}
