import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { inject, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@corvo/qa-engine/protocol";
import { stageConfigSchema } from "./config";
import { startStageServer, type RunningStage } from "./server";
import { TEST_TOKENS } from "./test-stage-client";

const permissions = [
  "view_list",
  "view_snapshot",
  "view_text",
  "view_screenshot",
  "web_goto",
  "web_back",
  "web_reload",
  "web_click",
  "web_fill",
  "web_press",
  "web_select",
  "web_scroll",
  "web_wait_for",
  "web_open_window",
];
let fixture: Server;
let stage: RunningStage;
let client: Client;
let origin: string;
let dir: string;
let requests: string[];
const html = `<!doctype html><html><body>
<form onsubmit="event.preventDefault();document.querySelector('output').textContent='Saved '+document.querySelector('input').value">
<label>Name<input name="name"></label><label>Color<select><option>Red</option><option>Blue</option></select></label>
<button>Save</button><output></output></form>
<a href="/next">Next</a><button onclick="fetch('/write',{method:'POST'}).then(()=>document.querySelector('output').textContent='Written').catch(()=>document.querySelector('output').textContent='Blocked')">Write</button>
<div role="region" aria-label="Scroll box" style="height:80px;overflow:auto"><div style="height:400px">Scrollable</div></div>
<div style="height:2200px"></div><button>Bottom answer</button>
</body></html>`;

beforeEach(async () => {
  requests = [];
  fixture = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === "/redirect") {
      res.writeHead(302, {
        location: `http://localhost:${(fixture.address() as AddressInfo).port}/outside`,
      });
      res.end();
      return;
    }
    if (req.url === "/chain") {
      res.writeHead(302, { location: "/redirect" });
      res.end();
      return;
    }
    if (req.url === "/popup-chain") {
      res.writeHead(302, {
        location: `http://localhost:${(fixture.address() as AddressInfo).port}/popup-outside`,
      });
      res.end();
      return;
    }
    if (req.url === "/worker.js") {
      res.setHeader("content-type", "text/javascript");
      res.end("fetch('/chain').catch(()=>{}).finally(()=>postMessage('Worker settled'))");
      return;
    }
    if (req.url === "/state") {
      res.setHeader("content-type", "text/html");
      res.end(
        `<body><p>${req.headers.cookie?.includes("session=private-cookie-value") ? "Cookie present" : "No cookie"}</p><p id="state"></p><script>document.querySelector('#state').textContent=localStorage.getItem('auth')==='private-local-value'?'Storage present':'No storage'</script></body>`
      );
      return;
    }
    if (req.url === "/network") {
      res.setHeader("content-type", "text/html");
      res.end(`<body><img src="http://localhost:${(fixture.address() as AddressInfo).port}/image"><iframe src="/chain"></iframe><script>
      Promise.all(['HEAD','OPTIONS','POST','PUT','PATCH','DELETE'].map(method=>fetch(['HEAD','OPTIONS'].includes(method)?'/safe-method':'/mutate',{method}).catch(()=>{}))).then(()=>{const p=document.createElement('p');p.textContent='Requests settled';document.body.append(p)});
      new WebSocket('ws://127.0.0.1:${(fixture.address() as AddressInfo).port}/socket');
      const worker = new Worker('/worker.js'); worker.onmessage = event => {const p=document.createElement('p');p.textContent=event.data;document.body.append(p)};
      window.open('/popup-chain');
      </script></body>`);
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(req.url === "/next" ? "<h1>Next page</h1>" : html);
  });
  fixture.on("upgrade", (req, socket) => {
    requests.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  await new Promise<void>((resolve) => fixture.listen(0, "0.0.0.0", resolve));
  origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "qa-pages-"));
});
afterEach(async () => {
  await client?.close();
  await stage?.close();
  await new Promise<void>((resolve) => {
    fixture.close(() => resolve());
    fixture.closeAllConnections();
  });
  await rm(dir, { recursive: true, force: true });
});
async function start(target = "dev") {
  stage = await startStageServer(
    stageConfigSchema.parse({
      ...TEST_TOKENS,
      port: 0,
      dir,
      page: {
        isolation: inject("isolation"),
        target,
        allowedOrigins: [origin],
        timeoutMs: 5000,
        permissions: { alice: permissions, bob: permissions },
      },
    })
  );
  client = new Client({ name: "page-test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${stage.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}` } },
    })
  );
}
async function control(path: string, body: JsonObject) {
  return fetch(`${stage.url}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TEST_TOKENS.conductorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}
async function open(extra: JsonObject = {}) {
  const response = await control("/views", {
    actor: "alice",
    view: "web",
    type: "page",
    url: origin,
    ...extra,
  });
  expect(response.status).toBe(200);
  return response.json();
}
async function call(name: string, args: JsonObject = {}) {
  const result = await client.callTool({
    name,
    arguments: name === "view_list" ? {} : { view: "web", ...args },
  });
  const content = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content.find((item) => item.type === "text")!.text!) as {
    ok: boolean;
    data?: JsonObject;
    error?: { code: string };
    shot?: string;
  };
}
async function ref(name: string) {
  const snapshot = await call("view_snapshot");
  const line = String(snapshot.data!.text)
    .split("\n")
    .find((line) => line.includes(`"${name}"`));
  expect(line).toBeDefined();
  return line!.match(/\[ref=([^\]]+)\]/)![1]!;
}

describe("real page views and MCP tools", () => {
  it("applies a per-view override without exposing it in actor tools", async () => {
    await start();
    const isolation = inject("isolation") === "context" ? "process" : "context";
    expect(await open({ isolation })).toMatchObject({ isolation });
    expect(stage.log.after(0).find((e) => e.kind === "view_opened")).toMatchObject({ isolation });
    const listed = await call("view_list");
    expect(listed.ok).toBe(true);
    expect(JSON.stringify(listed.data)).not.toContain("isolation");
  });
  it("completes a form using snapshots and refs, with semantic action evidence", async () => {
    await start();
    await open();
    expect((await call("web_fill", { ref: await ref("Name"), value: "Alice" })).ok).toBe(true);
    expect((await call("web_press", { ref: await ref("Name"), key: "End" })).ok).toBe(true);
    expect((await call("web_select", { ref: await ref("Color"), values: ["Blue"] })).ok).toBe(true);
    const clicked = await call("web_click", { ref: await ref("Save") });
    expect(clicked.ok).toBe(true);
    expect(clicked.data!.snapshot).toContain("Saved Alice");
    expect((await call("web_wait_for", { text: "Saved Alice" })).ok).toBe(true);
    const action = stage.log
      .after(0)
      .find((event) => event.kind === "action" && event.tool === "web_click");
    expect(action).toMatchObject({
      target: {
        layer: "semantic",
        role: "button",
        name: "Save",
        point: { x: expect.any(Number), y: expect.any(Number) },
      },
    });
    expect((await readFile(join(dir, clicked.shot!))).subarray(1, 4).toString()).toBe("PNG");
    expect((await call("web_goto", { url: `${origin}/next` })).data!.snapshot).toContain(
      "Next page"
    );
    expect((await call("web_back")).data!.snapshot).toContain("Name");
    expect((await call("web_click", { ref: await ref("Next") })).data!.snapshot).toContain(
      "Next page"
    );
    expect((await call("web_back")).ok).toBe(true);
    expect((await call("web_reload")).ok).toBe(true);
    expect((await call("web_wait_for", { ref: await ref("Save") })).ok).toBe(true);
  }, 20000);

  it("loads storageState without returning or recording it and isolates actors/windows", async () => {
    await start();
    const storageState = {
      cookies: [
        {
          name: "session",
          value: "private-cookie-value",
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [{ origin, localStorage: [{ name: "auth", value: "private-local-value" }] }],
    };
    const response = await open({ storageState, url: `${origin}/state` });
    expect((await call("view_text")).data!.text).toContain("Cookie present");
    expect((await call("view_text")).data!.text).toContain("Storage present");
    expect(JSON.stringify(response)).not.toContain("private-");
    const second = await call("web_open_window", { newView: "second", url: `${origin}/state` });
    expect(second.ok).toBe(true);
    expect(second.data!.snapshot).toContain("Cookie present");
    expect(second.data!.snapshot).toContain("Storage present");
    await open({ actor: "bob", view: "bob", url: `${origin}/state` });
    await open({ view: "fresh", url: `${origin}/state` });
    expect((await call("view_text", { view: "fresh" })).data!.text).toContain("No cookie");
    expect((await call("view_text", { view: "fresh" })).data!.text).toContain("No storage");
    expect((await call("web_click", { view: "bob", ref: "e1" })).ok).toBe(false);
    expect(JSON.stringify(stage.log.after(0))).not.toContain("private-");
    expect(await readFile(join(dir, "events.ndjson"), "utf8")).not.toContain("private-");
    expect((await control("/views/close", { view: "web" })).status).toBe(200);
    expect((await call("view_snapshot")).ok).toBe(false);
    expect((await call("view_snapshot", { view: "second" })).ok).toBe(false);
    expect((await call("view_snapshot", { view: "fresh" })).ok).toBe(true);
  }, 15000);

  it("rejects external URLs and redirect chains, and blocks prod writes", async () => {
    await start("prod");
    await open();
    expect(
      (
        await call("web_goto", {
          url: `http://localhost:${(fixture.address() as AddressInfo).port}/outside`,
        })
      ).ok
    ).toBe(false);
    expect((await call("web_goto", { url: `${origin}/chain` })).ok).toBe(false);
    expect(requests).not.toContain("GET /outside");
    await call("web_goto", { url: origin });
    await call("web_click", { ref: await ref("Write") });
    expect((await call("web_wait_for", { text: "Blocked" })).ok).toBe(true);
    expect(requests).not.toContain("POST /write");
    await call("web_goto", { url: `${origin}/network` });
    expect((await call("web_wait_for", { text: "Requests settled" })).ok).toBe(true);
    expect((await call("web_wait_for", { text: "Worker settled" })).ok).toBe(true);
    expect(requests).toEqual(expect.arrayContaining(["HEAD /safe-method", "OPTIONS /safe-method"]));
    expect(
      requests.some(
        (request) =>
          request.includes("/mutate") ||
          request.includes("/image") ||
          request.includes("/outside") ||
          request.includes("/socket") ||
          request.includes("/popup-")
      )
    ).toBe(false);
    expect(
      (await control("/views", { actor: "unknown", view: "bad", type: "page", url: origin })).status
    ).toBe(403);
  }, 15000);

  it("verifies actual scroll movement and refuses an offscreen answer after one retry", async () => {
    await start();
    await open();
    const bottom = await ref("Bottom answer");
    const failed = await call("web_scroll", { deltaY: -500, targetRef: bottom });
    expect(failed).toMatchObject({ ok: false, error: { code: "pixel_fallback_required" } });
    const event = stage.log.after(0).at(-1);
    expect(event).toMatchObject({ ok: false, target: { layer: "semantic", ref: bottom } });
    const scrolled = await call("web_scroll", { deltaY: 4000, targetRef: bottom });
    expect(scrolled.ok).toBe(true);
    expect(scrolled.data!.attempts).toBe(1);
    expect(scrolled.data!.snapshot).toContain("Bottom answer");
    expect((await call("web_scroll", { deltaY: -4000 })).ok).toBe(true);
    expect((await call("web_scroll", { ref: await ref("Scroll box"), deltaY: 100 })).ok).toBe(true);
  }, 15000);
});
