import { createServer, type Server, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SetStepRequest } from "@corvo/qa-engine/protocol";
import { PageRecording } from "./page-recording";
import type { PageView } from "./page-views";
import { pageConfigSchema } from "./page-policy";
import { startStageServer, type RunningStage } from "./server";
import { TEST_TOKENS, TestStageClient } from "./test-stage-client";

let dir: string;
let origin: string;
let fixture: Server;
let stage: RunningStage;
let control: TestStageClient;
let agent: Client;
let pending: ServerResponse | undefined;
let entries: Map<string, PageView>;
let boundaries: SetStepRequest[];
beforeEach(async () => {
  entries = new Map();
  boundaries = [];
  pending = undefined;
  const prepare = PageRecording.prototype.prepare;
  vi.spyOn(PageRecording.prototype, "prepare").mockImplementation(async function (
    this: PageRecording,
    entry,
    storage
  ) {
    entries.set(entry.info.view, entry);
    await prepare.call(this, entry, storage);
  });
  fixture = createServer((req, res) => {
    if (req.url === "/slow") {
      pending = res;
      return;
    }
    if (req.url === "/drop") {
      req.socket.destroy();
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end('<script>console.log("document opened")</script><h1>Replay step fixture</h1>');
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "replay-step-"));
  stage = await startStageServer(
    {
      host: "127.0.0.1",
      port: 0,
      dir,
      ...TEST_TOKENS,
      page: pageConfigSchema.parse({
        target: "dev",
        allowedOrigins: [origin],
        permissions: { alice: ["web_goto", "web_open_window", "step_done"] },
      }),
    },
    {
      drivers: {
        setStep: async (request) => {
          boundaries.push(request);
          return request;
        },
      },
    }
  );
  control = new TestStageClient(stage.url, TEST_TOKENS.conductorToken);
  agent = new Client({ name: "replay-step-test", version: "0" });
  await agent.connect(
    new StreamableHTTPClientTransport(new URL(`${stage.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}` } },
    })
  );
});
afterEach(async () => {
  pending?.end("cleanup");
  await agent?.close();
  await stage?.close();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => {
    fixture.close(() => resolve());
    fixture.closeAllConnections();
  });
  await rm(dir, { recursive: true, force: true });
});
async function open(view: string, actor = "alice") {
  await control.openView({ actor, view, type: "page", url: origin });
  return entries.get(view)!;
}
async function start(actor: string, step?: string, level: SetStepRequest["level"] = "hybrid") {
  await control.setStep({ actor, step, level });
}

it("uses the single authenticated boundary for replay, expect, tool level and new-window diagnostics per actor", async () => {
  await start("alice", "first");
  const alice = await open("alice.web");
  const bob = await open("bob.web", "bob");
  await start("bob", "bob-step");
  await control.recordStart({ views: "all" });
  await alice.page.evaluate(() => {
    console.error("first-step error");
    setTimeout(() => {
      throw new Error("first-step page error");
    }, 0);
  });
  await expect
    .poll(() => stage.log.after(0))
    .toContainEqual(expect.objectContaining({ kind: "page_error", actor: "alice", step: "first" }));
  expect(
    await control.expect({
      actor: "alice",
      view: "alice.web",
      step: "first",
      condition: { type: "web.no_console_errors" },
    })
  ).toMatchObject({ passed: false });
  const forged = new TestStageClient(stage.url, TEST_TOKENS.actorTokens.alice);
  await expect(forged.setStep({ actor: "alice", step: "forged", level: "pixel" })).rejects.toThrow(
    "403"
  );
  await expect(control.setStep({ actor: "unknown", step: "bad", level: "hybrid" })).rejects.toThrow(
    "403"
  );
  await alice.page.evaluate(() => console.log("after rejected boundary"));
  await start("alice", "second", "pixel");
  expect((await agent.listTools()).tools.map(({ name }) => name)).not.toContain("web_goto");
  expect(
    await control.expect({
      actor: "alice",
      view: "alice.web",
      step: "second",
      condition: { type: "web.no_console_errors" },
    })
  ).toMatchObject({ passed: true });
  await agent.callTool({ name: "step_done", arguments: {} });
  expect(
    (
      await agent.callTool({
        name: "web_goto",
        arguments: { view: "alice.web", url: origin },
      })
    ).isError
  ).toBe(true);
  await alice.page.evaluate(async () => {
    console.warn("second-step warning");
    await fetch("/drop").catch(() => {});
  });
  await bob.page.evaluate(() => console.log("bob unchanged"));
  await start("alice");
  expect((await agent.listTools()).tools.map(({ name }) => name)).toContain("web_goto");
  await alice.page.evaluate(async () => {
    console.log("cleared step");
    await fetch("/after-clear");
  });
  await start("alice", "new-window");
  expect(
    (
      await agent.callTool({
        name: "web_goto",
        arguments: { view: "alice.web", url: "http://localhost:1/forbidden" },
      })
    ).isError
  ).toBe(true);
  expect(
    (
      await agent.callTool({
        name: "web_open_window",
        arguments: { view: "alice.web", newView: "child", url: origin },
      })
    ).isError
  ).not.toBe(true);
  await entries.get("child")!.page.evaluate(() => console.log("child step"));
  await control.recordStop({ views: "all" });
  const destination = join(dir, "../", `${dir.split("/").at(-1)}-export`);
  try {
    await control.flushArtifacts({ destination: { type: "directory", path: destination } });
    const events = (await readFile(join(destination, "events.ndjson"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "console",
          text: "document opened",
          actor: "alice",
          step: "first",
        }),
        expect.objectContaining({
          kind: "network",
          view: "alice.web",
          actor: "alice",
          step: "first",
          status: 200,
        }),
        expect.objectContaining({
          kind: "console",
          text: "after rejected boundary",
          actor: "alice",
          step: "first",
        }),
        expect.objectContaining({
          kind: "page_error",
          message: "first-step page error",
          actor: "alice",
          step: "first",
        }),
        expect.objectContaining({
          kind: "console",
          text: "second-step warning",
          actor: "alice",
          step: "second",
        }),
        expect.objectContaining({
          kind: "network",
          url: `${origin}/drop`,
          actor: "alice",
          step: "second",
          error: expect.any(String),
        }),
        expect.objectContaining({
          kind: "console",
          text: "bob unchanged",
          actor: "bob",
          step: "bob-step",
        }),
        expect.objectContaining({
          kind: "console",
          text: "child step",
          view: "child",
          actor: "alice",
          step: "new-window",
        }),
        expect.objectContaining({
          kind: "action",
          tool: "step_done",
          actor: "alice",
          step: "second",
          ok: true,
        }),
        expect.objectContaining({
          kind: "action",
          tool: "web_goto",
          actor: "alice",
          step: "new-window",
          ok: false,
        }),
      ])
    );
    expect(events.find((event) => event.text === "cleared step")).not.toHaveProperty("step");
    const clearRequest = events.find(
      (event) => event.kind === "network" && event.url === `${origin}/after-clear`
    );
    expect(clearRequest).toMatchObject({ actor: "alice", status: 200 });
    expect(clearRequest).not.toHaveProperty("step");
    expect(events.filter((event) => event.kind === "step_started")).toEqual([]);
    expect(boundaries).toEqual([
      { actor: "alice", step: "first", level: "hybrid" },
      { actor: "bob", step: "bob-step", level: "hybrid" },
      { actor: "alice", step: "second", level: "pixel" },
      { actor: "alice", level: "hybrid" },
      { actor: "alice", step: "new-window", level: "hybrid" },
    ]);
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}, 20000);

it("keeps late network responses in the request-start step and tags a real page crash with the current step", async () => {
  const { page, context } = await open("alice.web");
  await start("alice", "request-step");
  await page.evaluate(() => {
    void fetch("/slow");
  });
  await expect.poll(() => pending !== undefined).toBe(true);
  await start("alice", "crash-step");
  pending!.end("late response");
  await expect
    .poll(() => stage.log.after(0))
    .toContainEqual(
      expect.objectContaining({
        kind: "network",
        url: `${origin}/slow`,
        actor: "alice",
        step: "request-step",
        status: 200,
      })
    );
  const cdp = await context.newCDPSession(page);
  const crashed = page.waitForEvent("crash", { timeout: 5000 });
  void cdp.send("Page.crash").catch(() => {});
  await crashed;
  expect(stage.log.after(0)).toContainEqual(
    expect.objectContaining({
      kind: "page_crash",
      view: "alice.web",
      actor: "alice",
      step: "crash-step",
    })
  );
}, 15000);

it("omits diagnostic content when current storage is unavailable while preserving its step and cleanup", async () => {
  const { page, context } = await open("alice.web");
  await start("alice", "unavailable-state");
  await control.recordStart({ views: "all" });
  vi.spyOn(context, "storageState").mockRejectedValueOnce(new Error("Browser state unavailable"));
  await page.evaluate(() => console.log("unknown-dynamic-private-value"));
  await expect
    .poll(() => stage.log.after(0))
    .toContainEqual(
      expect.objectContaining({
        kind: "console",
        actor: "alice",
        step: "unavailable-state",
        text: "Diagnostic content omitted: browser state unavailable or message too long",
      })
    );
  await control.recordStop({ views: "all" });
  expect(
    (await control.flushArtifacts({ destination: { type: "directory", path: dir } })).artifacts
  ).toContainEqual(expect.objectContaining({ path: "events.ndjson" }));
  expect(await readFile(join(dir, "events.ndjson"), "utf8")).not.toContain(
    "unknown-dynamic-private-value"
  );
});
