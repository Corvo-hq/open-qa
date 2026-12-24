import { createServer, type RequestListener, type ServerResponse } from "node:http";
import { once } from "node:events";
import { setTimeout as reconnectDelay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { controlSchemas, type RunEvent } from "@corvo/qa-engine/protocol";
import { HttpStageClient } from "./http-stage-client";

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(actual.setTimeout) };
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
const event = (seq: number): RunEvent => ({
  kind: "agent_text",
  seq,
  t: seq,
  by: "agent",
  text: "中文",
});
async function serve(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  return `http://127.0.0.1:${address.port}`;
}
function sse(res: ServerResponse, events: RunEvent[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(events.map((item) => `id: ${item.seq}\r\ndata:${JSON.stringify(item)}\r\n\r\n`).join(""));
}
describe("HttpStageClient", () => {
  it("lets fire use the caller's step deadline instead of the ordinary HTTP timeout", async () => {
    const response = { barrier: "send", actions: [], maxSkewMs: 0 };
    const url = await serve((_req, res) => {
      setTimeout(() => res.end(JSON.stringify(response)), 80);
    });
    const client = new HttpStageClient(
      { endpoint: url, conductorToken: "private-token" },
      { requestTimeoutMs: 10 }
    );
    await expect(
      client.fire({ barrier: "send", actors: ["alice", "bob"] }, AbortSignal.timeout(2_000))
    ).resolves.toEqual(response);
    await expect(client.health()).rejects.toThrow();
  });
  it("still bounds fire by cancellation and by the default timeout without a caller signal", async () => {
    const url = await serve(() => {});
    const client = new HttpStageClient(
      { endpoint: url, conductorToken: "private-token" },
      { requestTimeoutMs: 20 }
    );
    const request = { barrier: "send", actors: ["alice", "bob"] };
    await expect(client.fire(request)).rejects.toThrow();
    const controller = new AbortController();
    const pending = client.fire(request, controller.signal);
    controller.abort(new Error("Run canceled"));
    await expect(pending).rejects.toThrow("Run canceled");
  });
  it("uses the control routes, bearer token and shared schemas", async () => {
    const cases = [
      [
        "executeTools",
        "/tools/execute",
        { calls: [{ actor: "alice", tool: "view_list", args: {} }] },
        { results: [{ ok: true, data: {}, ms: 0 }] },
      ],
      [
        "fire",
        "/fire",
        { barrier: "send", actors: ["alice", "bob"] },
        {
          barrier: "send",
          actions: [
            { actor: "alice", step: "send/alice", tool: "web_click", startedAt: 10, ok: true },
            { actor: "bob", step: "send/bob", tool: "web_click", startedAt: 12, ok: true },
          ],
          maxSkewMs: 2,
        },
      ],
      [
        "setStep",
        "/actor/step",
        { actor: "alice", step: "canvas", level: "pixel" },
        { actor: "alice", step: "canvas", level: "pixel" },
      ],
      [
        "openView",
        "/views",
        { actor: "alice", view: "web", type: "page", url: "https://example.com" },
        { actor: "alice", view: "web", type: "page", url: "https://example.com" },
      ],
      [
        "renderView",
        "/views/render",
        { view: "chat", content: { template: "chat", title: "Alerts", messages: [] } },
        { view: "chat", rendered: true },
      ],
      ["closeView", "/views/close", { view: "web" }, { view: "web", closed: true }],
      [
        "expect",
        "/expect",
        { actor: "alice", view: "web", condition: { type: "web.visible" } },
        { passed: true, evidence: {}, condition: { type: "web.visible" } },
      ],
      ["recordStart", "/record/start", { views: "all" }, { format: "rrweb", recordings: [] }],
      ["recordStop", "/record/stop", { views: "all" }, { format: "rrweb", recordings: [] }],
      [
        "flushArtifacts",
        "/artifacts/flush",
        { destination: { type: "directory", path: "/tmp/output" } },
        { artifacts: [] },
      ],
    ] as const;
    let current = 0;
    const url = await serve(async (req, res) => {
      expect(req.headers.authorization).toBe("Bearer private-token");
      if (req.url === "/health") {
        res.end(JSON.stringify({ status: "ready", t: 0 }));
        return;
      }
      const test = cases[current++];
      expect(req.method).toBe("POST");
      expect(req.url).toBe(test![1]);
      let body = "";
      for await (const chunk of req) body += chunk;
      expect(JSON.parse(body)).toEqual(test![2]);
      res.end(JSON.stringify(test![3]));
    });
    const client = new HttpStageClient({ endpoint: url, conductorToken: "private-token" });
    expect((await client.health()).status).toBe("ready");
    for (const [name, , request, response] of cases) {
      // The table is validated by the same protocol schemas as the adapter.
      const method = client[name] as (request: unknown) => Promise<unknown>;
      expect(await method(controlSchemas[name].request.parse(request))).toEqual(response);
    }
  });
  it("reconnects from the last delivered seq and suppresses duplicates", async () => {
    const cursors: string[] = [];
    const url = await serve((req, res) => {
      cursors.push(req.url!);
      expect(req.headers.authorization).toBe("Bearer private-token");
      if (cursors.length === 1) sse(res, [event(2), event(3)]);
      else sse(res, [event(3), event(4)]);
    });
    const client = new HttpStageClient(
      { endpoint: url, conductorToken: "private-token" },
      { reconnectDelayMs: 1 }
    );
    const events: RunEvent[] = [];
    for await (const item of client.events(1)) {
      events.push(item);
      if (item.seq === 4) break;
    }
    expect(events).toEqual([event(2), event(3), event(4)]);
    expect(cursors).toEqual(["/events?afterSeq=1", "/events?afterSeq=3"]);
  });
  it("parses fragmented UTF-8, comments, CRLF and multiline data", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const bytes = Buffer.from(
        `: heartbeat\r\n\r\ndata: ${JSON.stringify(event(1)).replace(',"seq"', ',\r\ndata: "seq"')}\r\n\r\n`
      );
      for (const byte of bytes) res.write(Buffer.from([byte]));
      res.end();
    });
    const client = new HttpStageClient({ endpoint: url, conductorToken: "private-token" });
    for await (const item of client.events(0)) {
      expect(item).toEqual(event(1));
      break;
    }
  });
  it.each([401, 403, 400])(
    "fails on HTTP %i without retrying or exposing a response body",
    async (status) => {
      let requests = 0;
      const url = await serve((_req, res) => {
        requests++;
        res.writeHead(status);
        res.end("private-token");
      });
      const client = new HttpStageClient({ endpoint: url, conductorToken: "private-token" });
      await expect(client.events(0)[Symbol.asyncIterator]().next()).rejects.toThrow(
        `GET /events failed with ${status}`
      );
      expect(requests).toBe(1);
      await expect(client.health()).rejects.toThrow(`GET /health failed with ${status}`);
    }
  );
  it("rejects malformed responses and events without leaking values", async () => {
    const url = await serve((req, res) => {
      if (req.url?.startsWith("/events")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"secret":"private-token"}\n\n');
      } else res.end('{"secret":"private-token"}');
    });
    const client = new HttpStageClient({ endpoint: url, conductorToken: "private-token" });
    await expect(client.health()).rejects.toThrow("Invalid stage response for GET /health");
    await expect(client.events(0)[Symbol.asyncIterator]().next()).rejects.toThrow(
      "Stage event: invalid field kind"
    );
  });
  it("names an invalid URL event without exposing its value", async () => {
    const url = await serve((_req, res) =>
      sse(res, [
        {
          seq: 1,
          t: 0,
          kind: "network",
          by: "system",
          view: "web",
          url: "private-token\nsecret",
          method: "GET",
          ms: 0,
        },
      ])
    );
    const client = new HttpStageClient({ endpoint: url, conductorToken: "private-token" });
    await expect(client.events(0)[Symbol.asyncIterator]().next()).rejects.toThrow(
      new Error("Stage event (network): invalid field url")
    );
  });
  it("retries transient failures and resumes after a stream is cut mid-frame", async () => {
    const requests: string[] = [];
    const url = await serve((req, res) => {
      requests.push(req.url!);
      if (requests.length === 1) {
        res.writeHead(503);
        res.end();
      } else if (requests.length === 2) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify(event(1))}\n\ndata: {`);
        setTimeout(() => res.destroy(), 10);
      } else sse(res, [event(2)]);
    });
    const client = new HttpStageClient(
      { endpoint: url, conductorToken: "private-token" },
      { reconnectDelayMs: 1 }
    );
    const received: RunEvent[] = [];
    for await (const item of client.events(0)) {
      received.push(item);
      if (item.seq === 2) break;
    }
    expect(received).toEqual([event(1), event(2)]);
    expect(requests).toEqual(["/events?afterSeq=0", "/events?afterSeq=0", "/events?afterSeq=1"]);
  });
  it("cancels the reconnect delay", async () => {
    const controller = new AbortController();
    const url = await serve((_req, res) => {
      res.writeHead(503);
      res.end();
      setTimeout(() => controller.abort(), 20);
    });
    const client = new HttpStageClient(
      { endpoint: url, conductorToken: "private-token" },
      { reconnectDelayMs: 60_000 }
    );
    expect(await client.events(0, controller.signal)[Symbol.asyncIterator]().next()).toEqual({
      done: true,
      value: undefined,
    });
  });
  it("cancels a pending read", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(event(1))}\n\n`);
    });
    const client = new HttpStageClient({ endpoint: url, conductorToken: "private-token" });
    const controller = new AbortController();
    const stream = client.events(0, controller.signal)[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual(event(1));
    const next = stream.next();
    controller.abort();
    expect(await next).toEqual({ done: true, value: undefined });
    const preAborted = AbortSignal.abort();
    expect(await client.events(0, preAborted)[Symbol.asyncIterator]().next()).toEqual({
      done: true,
      value: undefined,
    });
    await expect(client.health(preAborted)).rejects.toThrow();
  });
});

describe("SSE recovery limits", () => {
  it("backs off, caps delays and rejects after the retry budget is exhausted", async () => {
    vi.mocked(reconnectDelay).mockClear();
    const times: number[] = [];
    const url = await serve((_req, res) => {
      times.push(performance.now());
      res.writeHead(503);
      res.end();
    });
    const client = new HttpStageClient(
      { endpoint: url, conductorToken: "private-token" },
      { reconnectDelayMs: 30, maxReconnectDelayMs: 90, maxReconnectAttempts: 4 }
    );
    await expect(client.events(0)[Symbol.asyncIterator]().next()).rejects.toThrow(
      "Stage event stream could not be re-established"
    );
    expect(times).toHaveLength(5);
    expect(vi.mocked(reconnectDelay).mock.calls).toHaveLength(4);
    for (const [index, call] of vi.mocked(reconnectDelay).mock.calls.entries()) {
      const capped = [30, 60, 90, 90][index]!;
      expect(call[0]).toBeGreaterThanOrEqual(capped * 0.8);
      expect(call[0]).toBeLessThanOrEqual(capped);
    }
    const gaps = times.slice(1).map((time, index) => time - times[index]!);
    expect(gaps[0]).toBeGreaterThanOrEqual(20);
    expect(gaps[1]).toBeGreaterThanOrEqual(43);
    expect(gaps[2]).toBeGreaterThanOrEqual(67);
    expect(gaps[3]).toBeGreaterThanOrEqual(67);
  });
  it("resets the consecutive retry budget only after a new event", async () => {
    const cursors: string[] = [];
    const url = await serve((req, res) => {
      cursors.push(req.url!);
      if (cursors.length === 1 || cursors.length === 3) {
        res.writeHead(503);
        res.end();
      } else sse(res, [event(cursors.length / 2)]);
    });
    const client = new HttpStageClient(
      { endpoint: url, conductorToken: "private-token" },
      { reconnectDelayMs: 1, maxReconnectAttempts: 2 }
    );
    const received: RunEvent[] = [];
    for await (const item of client.events(0)) {
      received.push(item);
      if (item.seq === 2) break;
    }
    expect(received).toEqual([event(1), event(2)]);
    expect(cursors).toEqual([
      "/events?afterSeq=0",
      "/events?afterSeq=0",
      "/events?afterSeq=1",
      "/events?afterSeq=1",
    ]);
  });
  it("limits retries when the stage cannot be reached", async () => {
    const client = new HttpStageClient(
      { endpoint: "http://127.0.0.1:0", conductorToken: "private-token" },
      { reconnectDelayMs: 1, maxReconnectAttempts: 1 }
    );
    await expect(client.events(0)[Symbol.asyncIterator]().next()).rejects.toThrow(
      "Stage event stream could not be re-established"
    );
  });
  it("reconnects a silent stream and still exhausts its retry budget", async () => {
    let requests = 0;
    const url = await serve((_req, res) => {
      requests++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
    });
    const client = new HttpStageClient(
      { endpoint: url, conductorToken: "private-token" },
      { reconnectDelayMs: 1, maxReconnectAttempts: 1, eventIdleTimeoutMs: 30 }
    );
    await expect(client.events(0)[Symbol.asyncIterator]().next()).rejects.toThrow(
      "Stage event stream could not be re-established"
    );
    expect(requests).toBe(2);
  });
  it("rejects a missing sequence instead of silently advancing the cursor", async () => {
    const url = await serve((_req, res) => sse(res, [event(1), event(3)]));
    const client = new HttpStageClient({ endpoint: url, conductorToken: "private-token" });
    const stream = client.events(0)[Symbol.asyncIterator]();
    expect((await stream.next()).value).toEqual(event(1));
    await expect(stream.next()).rejects.toThrow("Stage event sequence gap");
  });
});

it("does not reset the retry budget for heartbeat comments or duplicate events", async () => {
  let requests = 0;
  const url = await serve((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`: heartbeat\n\ndata: ${JSON.stringify(event(1))}\n\n`);
  });
  const client = new HttpStageClient(
    { endpoint: url, conductorToken: "private-token" },
    { reconnectDelayMs: 1, maxReconnectAttempts: 2 }
  );
  await expect(client.events(1)[Symbol.asyncIterator]().next()).rejects.toThrow(
    "Stage event stream could not be re-established"
  );
  expect(requests).toBe(3);
});

it("reports a denied initial navigation without echoing stage error text", async () => {
  const endpoint = await serve((_req, res) => {
    res
      .writeHead(403)
      .end(
        JSON.stringify({ error: { code: "url_forbidden", message: "synthetic private detail" } })
      );
  });
  const client = new HttpStageClient({ endpoint, conductorToken: "fake-token" });
  await expect(
    client.openView({ view: "page", actor: "alice", type: "page", url: "https://example.test/" })
  ).rejects.toThrow(/^POST \/views failed with 403: url_forbidden \(QA navigation policy\)$/);
});
