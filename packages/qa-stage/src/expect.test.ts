import sharp from "sharp";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { inject, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExpectResponse, JsonObject, SetStepRequest } from "@corvo/qa-engine/protocol";
import { stageConfigSchema } from "./config";
import { startStageServer, type RunningStage } from "./server";
import { PageViews } from "./page-views";
import { pageConfigSchema } from "./page-policy";
import { httpExpect } from "./http-expect";
import { TEST_TOKENS } from "./test-stage-client";

let fixture: Server;
let stage: RunningStage;
let client: Client;
let origin: string;
let dir: string;
let requests: string[];
let boundaries: SetStepRequest[];
const secret = "configured-private-secret";
const redactionOnly = [
  "redaction-only-value",
  "access-client-id-value",
  "access-client-secret-value",
];
beforeEach(async () => {
  requests = [];
  boundaries = [];
  fixture = createServer((req, res) => {
    requests.push(req.url!);
    const path = new URL(req.url!, "http://fixture.test").pathname;
    if (path === "/missing.png") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (path === "/closed.png") {
      req.socket.destroy();
      return;
    }
    if (path === "/network-image") {
      res.setHeader("content-type", "text/html");
      res.end('<img src="/closed.png">');
      return;
    }
    if (path === "/ok.svg") {
      res.setHeader("content-type", "image/svg+xml");
      res.end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'
      );
      return;
    }
    if (path === "/status") {
      res.writeHead(418);
      res.end();
      return;
    }
    if (path === "/redirect") {
      res.writeHead(302, {
        location: `http://localhost:${(fixture.address() as AddressInfo).port}/outside`,
      });
      res.end();
      return;
    }
    if (path === "/loop") {
      res.writeHead(302, { location: "/loop" });
      res.end();
      return;
    }
    if (path === "/hang") return;
    res.setHeader("content-type", "text/html");
    if (path === "/lazy") {
      res.end(
        '<img src="/ok.svg"><img loading="lazy" style="position:absolute;top:10000px" src="/missing.png">'
      );
      return;
    }
    if (path === "/flags") {
      res.end('<script>console.error("HTTP 401 https://example.test/page1.png true en")</script>');
      return;
    }
    if (path === "/images") {
      res.end('<img src="/ok.svg"><img src="/missing.png?token=image-private-value">');
      return;
    }
    if (path === "/errors") {
      res.end(
        `<script>console.error('old-step-error'); fetch('/missing.png').catch(()=>{})</script><p>Errors emitted</p>`
      );
      return;
    }
    if (path === "/hook-storage") {
      res.end(
        '<body style="margin:0;color:red;background:white;font:20px/32px monospace"><div>Signed in. Session hook-session-7f3c9a</div><div id="device"></div><script>document.getElementById("device").textContent="Device "+localStorage.getItem("device")</script>'
      );
      return;
    }
    if (path === "/private") {
      res.end(`<script>
        document.cookie='dynamic=dynamic-private-cookie';localStorage.setItem('dynamic','dynamic-private-storage');
        console.error(${JSON.stringify([TEST_TOKENS.conductorToken, TEST_TOKENS.actorTokens.alice, secret].join(" "))});
        console.error(document.cookie+' '+localStorage.getItem('auth')+' '+localStorage.getItem('dynamic'));
        console.error('https://user:private-password@example.test/broken?token=query-private-value#fragment-private-value');
        console.error('Authorization: Bearer arbitrary-private-token');
        console.error('storageState='+JSON.stringify({cookies:document.cookie}));
        console.error(JSON.parse(localStorage.getItem('session-cache')).session.access_token);
        console.error('api_key=private-api-key X-Api-Key: private-header-key jwt=private-jwt sid=private-sid');
      </script>`);
      return;
    }
    res.end(
      '<h1>Welcome</h1><button>Save</button><p hidden>Hidden text</p><div style="position:absolute;top:3000px">Offscreen text</div><img src="/ok.svg"><script>setTimeout(()=>{const p=document.createElement("p");p.textContent="Delayed answer";document.body.append(p)},200)</script>'
    );
  });
  await new Promise<void>((resolve) => fixture.listen(0, "0.0.0.0", resolve));
  origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "qa-expect-"));
  stage = await startStageServer(
    stageConfigSchema.parse({
      ...TEST_TOKENS,
      port: 0,
      dir,
      page: {
        isolation: inject("isolation"),
        target: "dev",
        access: {
          origin: "https://access.example.test",
          clientId: redactionOnly[1],
          clientSecret: redactionOnly[2],
        },
        allowedOrigins: [origin],
        // Match the other browser fixtures: cold Chromium startup can exceed a
        // second on shared runners. The hanging HTTP check uses a separate config.
        timeoutMs: 5000,
        permissions: { alice: ["web_goto", "step_done", "web_open_window", "view_text"] },
      },
    }),
    {
      gateway: { secrets: { test: secret } },
      redactions: [redactionOnly[0]!],
      drivers: {
        setStep: async (request) => {
          boundaries.push(request);
          return request;
        },
      },
    }
  );
  client = new Client({ name: "expect-test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${stage.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}` } },
    })
  );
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
async function control(path: string, body: JsonObject, token: string = TEST_TOKENS.conductorToken) {
  return fetch(`${stage.url}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function open(extra: JsonObject = {}) {
  expect(
    (await control("/views", { actor: "alice", view: "web", type: "page", url: origin, ...extra }))
      .status
  ).toBe(200);
}
async function start(step = "read", actor = "alice", level: SetStepRequest["level"] = "hybrid") {
  const response = await control("/actor/step", { actor, step, level });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ actor, step, level });
}
async function check(condition: JsonObject, step = "read", view = "web"): Promise<ExpectResponse> {
  const response = await control("/expect", { actor: "alice", view, step, condition });
  expect(response.status).toBe(200);
  return response.json();
}
async function tool(name: string, args: JsonObject) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text?: string }>;
  const output = JSON.parse(content.find((item) => item.type === "text")!.text!);
  expect(output.ok, JSON.stringify(output)).toBe(true);
  return output;
}

it("checks URLs, viewport-visible text/roles, loaded images and HTTP status through the control API", async () => {
  await open();
  await start();
  expect((await check({ type: "web.url", matches: origin })).passed).toBe(true);
  expect((await check({ type: "web.url", matches: "/absent" })).passed).toBe(false);
  expect((await check({ type: "web.visible", text: "Welcome" })).passed).toBe(true);
  expect((await check({ type: "web.visible", role: "button", name: "Save" })).passed).toBe(true);
  for (const text of ["Hidden text", "Offscreen text", "Missing text"])
    expect((await check({ type: "web.visible", text })).passed).toBe(false);
  expect((await check({ type: "web.visible", role: "button" })).evidence.invalid).toBe(true);
  expect((await check({ type: "web.visible", text: "Delayed answer", within: "30s" })).passed).toBe(
    true
  );
  expect((await check({ type: "web.images_loaded", within: "1s" })).passed).toBe(true);
  expect(await check({ type: "http.status", url: `${origin}/status`, equals: 418 })).toMatchObject({
    passed: true,
    evidence: { actual: 418 },
  });
  expect(await check({ type: "http.status", url: `${origin}/status`, equals: 200 })).toMatchObject({
    passed: false,
    evidence: { expected: 200, actual: 418 },
  });
  expect(
    (await check({ type: "http.status", url: `${origin}/redirect`, equals: 200 })).passed
  ).toBe(false);
  expect(requests).not.toContain("/outside");
  expect(
    (await check({ type: "http.status", url: `${origin}/loop`, equals: 200 })).reason
  ).toContain("redirect limit");
  expect((await check({ type: "web.url", matches: origin })).passed).toBe(true);
}, 15000);

it("bounds a hanging HTTP request with a separate short adapter timeout", async () => {
  // No browser is needed: keep the HTTP deadline independent of Chromium startup.
  const http = httpExpect(
    pageConfigSchema.parse({
      isolation: inject("isolation"),
      target: "dev",
      allowedOrigins: [origin],
      timeoutMs: 1000,
    })
  )!;
  expect(
    await http(
      {
        actor: "alice",
        view: "web",
        condition: { type: "http.status", url: `${origin}/hang`, equals: 200, within: "100ms" },
      },
      { signal: new AbortController().signal, emit: (event) => stage.log.append(event) }
    )
  ).toMatchObject({
    passed: false,
    reason: "HTTP request failed or was blocked by the origin policy",
    evidence: { url: `${origin}/hang` },
  });
  expect(requests).toContain("/hang");
});

it("reports the broken image src and network failure and supports explicit console ignores", async () => {
  await open();
  await start();
  await tool("web_goto", { view: "web", url: `${origin}/images` });
  const images = await check({ type: "web.images_loaded", within: "100ms" });
  expect(images).toMatchObject({
    passed: false,
    evidence: {
      total: 2,
      failed: 1,
      images: [{ src: `${origin}/missing.png`, error: "HTTP 404" }],
    },
  });
  expect((await check({ type: "web.no_console_errors" })).passed).toBe(false);
  expect(
    (
      await check({
        type: "web.no_console_errors",
        ignore: ["HTTP 404", "Failed to load resource"],
      })
    ).passed
  ).toBe(true);
  await tool("web_goto", { view: "web", url: `${origin}/network-image` });
  const network = await check({ type: "web.images_loaded", within: "100ms" });
  expect(network).toMatchObject({
    passed: false,
    evidence: {
      images: [{ src: `${origin}/closed.png`, error: expect.stringMatching(/^net::ERR_/) }],
    },
  });
});

it("accepts only conductor step boundaries, isolates actors and tags MCP flow signals", async () => {
  await open();
  expect(
    (
      await control(
        "/actor/step",
        { actor: "alice", step: "forged", level: "pixel" },
        TEST_TOKENS.actorTokens.alice
      )
    ).status
  ).toBe(403);
  expect(
    (await control("/actor/step", { actor: "unknown", step: "bad", level: "hybrid" })).status
  ).toBe(403);
  expect((await control("/actor/step", { actor: "alice", step: "", level: "hybrid" })).status).toBe(
    400
  );
  await start("earlier");
  await tool("web_goto", { view: "web", url: `${origin}/errors` });
  expect((await check({ type: "web.no_console_errors" }, "earlier")).passed).toBe(false);
  await start("bob-step", "bob");
  expect((await check({ type: "web.no_console_errors" }, "earlier")).passed).toBe(false);
  await start();
  expect((await check({ type: "web.no_console_errors" })).passed).toBe(true);
  expect((await check({ type: "web.no_console_errors" }, "earlier")).passed).toBe(false);
  expect(boundaries).toEqual([
    { actor: "alice", step: "earlier", level: "hybrid" },
    { actor: "bob", step: "bob-step", level: "hybrid" },
    { actor: "alice", step: "read", level: "hybrid" },
  ]);
  await tool("step_done", { note: "Finished" });
  expect(
    stage.log.after(0).filter((event) => event.kind === "action" && event.tool === "step_done")
  ).toMatchObject([{ actor: "alice", step: "read", ok: true }]);
  await tool("web_open_window", { view: "web", newView: "child", url: origin });
  expect((await check({ type: "web.no_console_errors" }, "read", "child")).passed).toBe(true);
  expect(
    (
      await control("/expect", {
        actor: "bob",
        view: "web",
        step: "bob-step",
        condition: { type: "web.url", matches: origin },
      })
    ).status
  ).toBe(403);
}, 15000);

it("uses one conductor boundary for tool level, trusted actions and console/network scope, including clear", async () => {
  await open();
  await start("earlier");
  await tool("web_goto", { view: "web", url: `${origin}/errors` });
  await vi.waitFor(async () => {
    const result = await check({ type: "web.no_console_errors" }, "earlier");
    expect(result).toMatchObject({ passed: false });
    expect(JSON.stringify(result.evidence)).toContain("HTTP 404");
    expect(JSON.stringify(result.evidence)).toContain("old-step-error");
  });
  expect((await client.listTools()).tools.map(({ name }) => name)).toContain("web_goto");
  expect(
    (
      await control(
        "/actor/step",
        { actor: "alice", step: "forged", level: "pixel" },
        TEST_TOKENS.actorTokens.alice
      )
    ).status
  ).toBe(403);
  expect((await check({ type: "web.no_console_errors" }, "earlier")).passed).toBe(false);
  expect((await client.listTools()).tools.map(({ name }) => name)).toContain("web_goto");

  await start("pixel", "alice", "pixel");
  expect((await client.listTools()).tools.map(({ name }) => name)).not.toContain("web_goto");
  expect((await check({ type: "web.no_console_errors" }, "pixel")).passed).toBe(true);
  expect((await check({ type: "web.no_console_errors" }, "earlier")).passed).toBe(false);
  await tool("step_done", { note: "Pixel finished" });
  expect(
    stage.log.after(0).filter((event) => event.kind === "action" && event.tool === "step_done")
  ).toMatchObject([{ actor: "alice", step: "pixel", ok: true }]);

  const cleared = await control("/actor/step", { actor: "alice", level: "semantic" });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({ actor: "alice", level: "semantic" });
  expect((await client.listTools()).tools.map(({ name }) => name)).toContain("web_goto");
  expect((await check({ type: "web.no_console_errors" }, "pixel")).passed).toBe(false);
  await client.callTool({ name: "step_done", arguments: {} });
  expect(
    stage.log
      .after(0)
      .filter((event) => event.kind === "action" && event.tool === "step_done")
      .at(-1)
  ).toMatchObject({ actor: "alice", ok: false });
  expect(boundaries).toEqual([
    { actor: "alice", step: "earlier", level: "hybrid" },
    { actor: "alice", step: "pixel", level: "pixel" },
    { actor: "alice", level: "semantic" },
  ]);
}, 15000);

it("redacts supplied and dynamic browser state, tokens and URL credentials before responding or persisting evidence", async () => {
  await open({
    storageState: {
      cookies: [
        {
          name: "session",
          value: "configured-private",
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: false,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [
        {
          origin,
          localStorage: [
            { name: "auth", value: "supplied-private-storage" },
            {
              name: "session-cache",
              value: JSON.stringify({ session: { access_token: "nested-private-token" } }),
            },
          ],
        },
      ],
    },
  });
  await start();
  await tool("web_goto", { view: "web", url: `${origin}/private` });
  const result = await check({ type: "web.no_console_errors" });
  expect(result.passed).toBe(false);
  const unsupported = await check({ type: secret });
  expect(unsupported.condition?.type).toBe("***");
  const visible = await check({ type: "web.visible", text: secret });
  expect(visible.condition).toEqual({ type: "web.visible", text: "***" });
  expect(
    stage.log
      .after(0)
      .filter((event) => event.kind === "expect_result")
      .at(-1)
  ).toMatchObject({
    condition: visible.condition,
    result: { passed: visible.passed, evidence: visible.evidence },
  });
  for (const value of redactionOnly) {
    const response = await check({ type: "web.visible", text: value });
    expect(response.condition).toEqual({ type: "web.visible", text: "***" });
  }
  const serialized =
    JSON.stringify(result) +
    JSON.stringify(stage.log.after(0).filter((event) => event.kind === "expect_result")) +
    (await readFile(join(dir, "events.ndjson"), "utf8"));
  for (const value of [
    secret,
    ...redactionOnly,
    ...Object.values(TEST_TOKENS.actorTokens),
    TEST_TOKENS.conductorToken,
    "configured-private",
    "***-secret",
    "supplied-private-storage",
    "dynamic-private-cookie",
    "dynamic-private-storage",
    "private-password",
    "query-private-value",
    "fragment-private-value",
    "arbitrary-private-token",
    "nested-private-token",
    "private-api-key",
    "private-header-key",
    "private-jwt",
    "private-sid",
  ])
    expect(serialized).not.toContain(value);
});

it("keeps a real Chromium view usable when within expires during a page check", async () => {
  await open();
  await start();
  const run = PageViews.prototype.run;
  let delayed = false;
  const spy = vi.spyOn(PageViews.prototype, "run").mockImplementation(async function (
    this: PageViews,
    ...args
  ) {
    const [view, context, operation] = args;
    return run.call(this, view, context, async (page, operationContext) => {
      delayed = true;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return operation(page, operationContext);
    });
  });
  try {
    expect((await check({ type: "web.visible", text: "Absent", within: "1ms" })).passed).toBe(
      false
    );
  } finally {
    spy.mockRestore();
  }
  expect(delayed).toBe(true);
  expect((await check({ type: "web.url", matches: origin })).passed).toBe(true);
  expect(stage.log.after(0).filter((event) => event.kind === "view_closed")).toEqual([]);
});

it("preserves evidence and condition types with short browser state flags", async () => {
  await open({
    storageState: {
      cookies: [],
      origins: [
        {
          origin,
          localStorage: [
            { name: "flag", value: "1" },
            { name: "enabled", value: "true" },
            { name: "locale", value: "en" },
            { name: "letter", value: "e" },
          ],
        },
      ],
    },
  });
  await start();
  await tool("web_goto", { view: "web", url: `${origin}/flags` });
  const result = await check({ type: "web.no_console_errors" });
  expect(result).toMatchObject({
    condition: { type: "web.no_console_errors" },
    evidence: { failures: [{ message: "HTTP 401 https://example.test/page1.png true en" }] },
  });
  const longText = "x".repeat(4000);
  expect((await check({ type: "web.visible", text: longText })).condition).toEqual({
    type: "web.visible",
    text: longText,
  });
  const ignore = Array.from({ length: 100 }, (_, i) => `ignore-${i}`);
  expect((await check({ type: "web.no_console_errors", ignore })).condition).toEqual({
    type: "web.no_console_errors",
    ignore,
  });
  const matches = `${origin}/flags?tab=1`;
  expect((await check({ type: "web.url", matches })).condition).toEqual({
    type: "web.url",
    matches,
  });
  expect(await check({ type: "http.status", url: `${origin}/status`, equals: 200 })).toMatchObject({
    condition: { type: "http.status" },
    evidence: { expected: 200, actual: 418 },
  });
});

it("skips unrequested offscreen lazy images and identifies relative HTTP URLs", async () => {
  await open({ url: `${origin}/lazy` });
  await start();
  expect(await check({ type: "web.images_loaded" })).toMatchObject({
    passed: true,
    evidence: { total: 2, skipped: 1, failed: 0 },
  });
  expect(requests).not.toContain("/missing.png");
  expect(await check({ type: "http.status", url: "/api/health", equals: 200 })).toMatchObject({
    passed: false,
    reason: expect.stringContaining("url must be an absolute HTTP(S) URL"),
    evidence: { invalid: true },
  });
});

it("masks hook storage in MCP view_text without hiding an ordinary device ID in the image", async () => {
  const sid = "hook-session-7f3c9a",
    device = "hook-local-value-1";
  expect((await control("/redactions", { values: [sid, device] })).status).toBe(200);
  await open({
    url: origin + "/hook-storage",
    storageState: {
      cookies: [
        {
          name: "sid",
          value: sid,
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [{ origin, localStorage: [{ name: "device", value: device }] }],
    },
  });
  await start();
  const response = await tool("view_text", { view: "web" });
  expect(response.data.text).toBe("Signed in. Session ***\nDevice ***");
  const action = stage.log
    .after(0)
    .find((event) => event.kind === "action" && event.tool === "view_text");
  if (action?.kind !== "action" || !action.shot) throw new Error("Missing view_text screenshot");
  expect(action.shotMasked).toBe(true);
  const image = await readFile(join(dir, action.shot));
  for (const [top, visible] of [
    [0, false],
    [32, true],
  ] as const) {
    const pixels = await sharp(image)
      .extract({ left: 0, top, width: 600, height: 32 })
      .removeAlpha()
      .raw()
      .toBuffer();
    expect(pixels.some((red, i) => i % 3 === 0 && red > pixels[i + 1]!)).toBe(visible);
  }
});
