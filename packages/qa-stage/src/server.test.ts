import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { runEventSchema, type RunEvent } from "@corvo/qa-engine/protocol";
import { FakeClock } from "@corvo/qa-engine/testing";
import { StageError } from "./drivers";
import { MAX_EVENT_STREAMS, type RunningStage } from "./server";
import { startTestStage, TEST_TOKENS, TestStageClient } from "./test-stage-client";

const conductor = { authorization: `Bearer ${TEST_TOKENS.conductorToken}` };
const alice = { authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}` };
const view = { actor: "alice", view: "alice.web", type: "page", url: "https://example.com" };

let stage: RunningStage | undefined;
afterEach(async () => {
  await stage?.close();
  stage = undefined;
});

async function start(...args: Parameters<typeof startTestStage>): Promise<RunningStage> {
  stage = await startTestStage(...args);
  return stage;
}

function post(path: string, body: unknown, headers: Record<string, string> = conductor) {
  return fetch(`${stage?.url}${path}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function say(text: string): void {
  stage?.log.append({ kind: "agent_text", by: "agent", actor: "alice", text });
}

async function take(client: TestStageClient, afterSeq: number, count: number) {
  const controller = new AbortController();
  const events: RunEvent[] = [];
  for await (const event of client.events(afterSeq, controller.signal)) {
    events.push(event);
    if (events.length === count) break;
  }
  controller.abort();
  return events;
}

describe("health", () => {
  it("answers without a token with the stage time", async () => {
    const clock = new FakeClock(1234);
    const { url } = await start({ clock });
    const res = await fetch(`${url}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready", t: 1234 });
  });
});

describe("tokens", () => {
  it.each([
    ["no token", {}],
    ["an unknown token", { authorization: `Bearer ${"x".repeat(40)}` }],
    ["a token without Bearer", { authorization: TEST_TOKENS.conductorToken }],
  ])("rejects %s with 401 on every endpoint", async (_name, headers) => {
    const { url } = await start();
    for (const path of ["/views", "/expect", "/replay", "/evidence", "/mcp"]) {
      expect((await post(path, {}, headers)).status, path).toBe(401);
    }
    expect((await fetch(`${url}/events`, { headers })).status).toBe(401);
  });

  it("keeps actor tokens out of the control API and the conductor token out of MCP", async () => {
    const { url } = await start();
    expect((await post("/views", view, alice)).status).toBe(403);
    expect((await post("/replay", {}, alice)).status).toBe(403);
    expect((await post("/evidence", { actor: "alice", step: "login" }, alice)).status).toBe(403);
    expect((await fetch(`${url}/events`, { headers: alice })).status).toBe(403);
    const mcp = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, conductor);
    expect(mcp.status).toBe(403);
  });
});

describe("control API", () => {
  it("accepts new masking values only from the conductor and masks direct writer output", async () => {
    await start();
    const secret = "fake-dynamic-team-key";
    expect((await post("/redactions", { values: [secret] }, alice)).status).toBe(403);
    expect((await post("/redactions", { values: [secret] })).status).toBe(200);
    say(`hello ${secret}`);
    expect(stage!.log.after(0)).toEqual([expect.objectContaining({ text: "hello ***" })]);
    expect(await readFile(stage!.log.file, "utf8")).not.toContain(secret);
  });
  it.each([
    ["/views", view],
    ["/views/close", { view: "alice.web" }],
    ["/expect", { actor: "alice", view: "alice.web", condition: { type: "web.url" } }],
    ["/record/start", { views: "all" }],
    ["/record/stop", { views: "all" }],
    ["/artifacts/flush", { destination: { type: "directory", path: "out" } }],
  ])("answers %s with 501 until its driver exists", async (path, body) => {
    await start();
    const res = await post(path, body);
    expect(res.status).toBe(501);
    expect(await res.json()).toMatchObject({ error: { code: "not_implemented" } });
  });

  it("validates the request against the protocol before calling the driver", async () => {
    let called = false;
    await start({
      drivers: {
        openView: async () => {
          called = true;
          throw new Error("unreachable");
        },
      },
    });
    const res = await post("/views", { ...view, type: "video" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
    const broken = await fetch(`${stage?.url}/views`, {
      method: "POST",
      headers: conductor,
      body: "{",
    });
    expect(broken.status).toBe(400);
    expect(called).toBe(false);
  });

  it("returns the driver's response and records the events it emits", async () => {
    await start({
      drivers: {
        openView: async (request, { emit }) => {
          if (request.type !== "page") throw new Error("Expected page request");
          emit({ kind: "view_opened", by: "conductor", ...request });
          const { actor, view, type, url, viewport } = request;
          return { actor, view, type, url, viewport };
        },
      },
    });
    const res = await post("/views", view);
    expect(await res.json()).toEqual(view);
    expect(stage?.log.after(0)).toEqual([
      { seq: 1, t: expect.any(Number), by: "conductor", kind: "view_opened", ...view },
    ]);
  });

  it("passes a driver's StageError status to the conductor", async () => {
    await start({
      drivers: {
        closeView: async ({ view }) => {
          throw new StageError(404, "unknown_view", `Unknown view: ${view}`);
        },
      },
    });
    const res = await post("/views/close", { view: "nope" });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: "unknown_view", message: "Unknown view: nope" },
    });
  });

  it("answers an unexpected driver failure without its message and logs it without tokens", async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      await start({
        drivers: {
          closeView: async () => {
            throw new Error(`upstream rejected ${TEST_TOKENS.conductorToken}`);
          },
        },
      });
      const res = await post("/views/close", { view: "alice.web" });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: { code: "internal", message: "Internal stage error" },
      });
    } finally {
      console.error = original;
    }
    expect(errors.join("\n")).toContain("upstream rejected ***");
    expect(errors.join("\n")).not.toContain(TEST_TOKENS.conductorToken);
  });

  it("rejects a driver response the protocol does not allow", async () => {
    await start({ drivers: { closeView: async ({ view }) => ({ view, closed: false }) as never } });
    expect((await post("/views/close", { view: "alice.web" })).status).toBe(500);
  });
});

describe("event stream", () => {
  it("rejects an afterSeq that is not a nonnegative integer", async () => {
    const { url } = await start();
    for (const afterSeq of ["-1", "1.5", "abc", ""]) {
      const res = await fetch(`${url}/events?afterSeq=${afterSeq}`, { headers: conductor });
      expect(res.status, afterSeq).toBe(400);
    }
  });

  it("sends history, then live events, each with its seq as the SSE id", async () => {
    const { url } = await start();
    say("one");
    const res = await fetch(`${url}/events`, { headers: conductor });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    say("two");
    let text = "";
    while (!text.includes("id: 2\n")) text += (await reader.read()).value;
    await reader.cancel();
    expect(text).toContain(`id: 1\ndata: ${JSON.stringify(stage?.log.after(0)[0])}\n\n`);
  });

  it("resumes after a dropped connection without missing or repeating events", async () => {
    const clock = new FakeClock();
    const { url, log } = await start({ clock });
    const client = new TestStageClient(url, TEST_TOKENS.conductorToken);
    for (const text of ["a", "b", "c"]) {
      say(text);
      clock.advance(10);
    }
    const before = await take(client, 0, 2);

    // Written while nobody is listening.
    for (const text of ["d", "e"]) say(text);
    const resumed = take(client, before.at(-1)!.seq, 4);
    // Written after the second connection replayed its history.
    await new Promise((resolve) => setTimeout(resolve, 20));
    say("f");

    const all = [...before, ...(await resumed)];
    expect(all.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(all).toEqual(log.after(0));
    const file = (await readFile(log.file, "utf8")).trimEnd().split("\n");
    expect(file.map((line) => runEventSchema.parse(JSON.parse(line)))).toEqual(all);
  });

  it("prefers Last-Event-ID over the query, as EventSource reconnects send both", async () => {
    const { url } = await start();
    for (const text of ["a", "b", "c"]) say(text);
    const res = await fetch(`${url}/events?afterSeq=0`, {
      headers: { ...conductor, "last-event-id": "2" },
    });
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    const { value } = await reader.read();
    await reader.cancel();
    expect(value).toMatch(/^id: 3\n/);
  });

  it("never sends an event at or below afterSeq, even one ahead of the log", async () => {
    const { url } = await start();
    say("one");
    const client = new TestStageClient(url, TEST_TOKENS.conductorToken);
    const events = take(client, 3, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const text of ["two", "three", "four"]) say(text);
    expect((await events).map((event) => event.seq)).toEqual([4]);
  });

  it("lets a reader that stopped reading catch up later, in order", async () => {
    const { url, log } = await start();
    const res = await fetch(`${url}/events`, { headers: conductor });
    const big = "x".repeat(64 * 1024);
    for (let i = 0; i < 128; i++) say(`${i}${big}`);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes("id: 128\n")) text += (await reader.read()).value;
    await reader.cancel();
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
    expect(ids).toEqual(log.after(0).map((event) => event.seq));
  });

  it("refuses streams over the limit until one closes", async () => {
    const { url } = await start();
    const open = () => fetch(`${url}/events`, { headers: conductor });
    const streams = await Promise.all(Array.from({ length: MAX_EVENT_STREAMS }, open));
    expect(streams.map((res) => res.status)).toEqual(streams.map(() => 200));
    const refused = await open();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: { code: "too_many_streams" } });

    await streams[0]!.body!.cancel();
    let next = await open();
    for (let i = 0; next.status === 503 && i < 50; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      next = await open();
    }
    expect(next.status).toBe(200);
    await Promise.all([next, ...streams.slice(1)].map((res) => res.body!.cancel()));
  });

  it("ends open streams when the stage stops", async () => {
    const running = await start();
    const res = await fetch(`${running.url}/events`, { headers: conductor });
    const reader = res.body!.getReader();
    await running.close();
    stage = undefined;
    expect((await reader.read()).done).toBe(true);
  });
});
