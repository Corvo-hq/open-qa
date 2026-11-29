import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { FakeClock, FakeStage } from "@corvo/qa-engine/testing";
import { runEventSchema, type JsonObject } from "@corvo/qa-engine/protocol";
import type { SurfaceAdapter, ViewDriver } from "./surface-adapter";
import type { RunningStage } from "./server";
import { startTestStage, TEST_TOKENS } from "./test-stage-client";

let stage: RunningStage | undefined;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await stage?.close();
  stage = undefined;
});
async function connect(actor: keyof typeof TEST_TOKENS.actorTokens) {
  const client = new Client({ name: "gateway-test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${stage!.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens[actor]}` } },
    })
  );
  clients.push(client);
  return client;
}
function surface(): SurfaceAdapter & { views: ViewDriver } {
  return {
    name: "web",
    tools: [],
    views: {
      list: () => [{ actor: "alice", view: "web", type: "page", url: "https://example.com" }],
      observe: async () => ({
        shot: "shots/test.png",
        thumbnail: new Uint8Array([0]),
        fingerprint: "same",
      }),
      snapshot: async () => "button [ref=e1]",
      screenshot: async () => ({ data: "aW1hZ2U=", mimeType: "image/png" }),
      text: async () => "Hello",
    },
  };
}

describe("gateway over MCP", () => {
  it("accepts step identity only from the conductor and clears it after the turn", async () => {
    stage = await startTestStage();
    const alice = await connect("alice");
    const setStep = (token: string, actor: string, step: string | undefined) =>
      fetch(`${stage!.url}/actor/step`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ actor, step, level: "hybrid" }),
      });
    expect((await setStep(TEST_TOKENS.actorTokens.alice, "alice", "forged")).status).toBe(403);
    expect((await setStep(TEST_TOKENS.conductorToken, "missing", "inspect")).status).toBe(403);
    expect((await setStep(TEST_TOKENS.conductorToken, "alice", "inspect")).status).toBe(200);
    expect(await alice.callTool({ name: "step_done", arguments: {} })).toMatchObject({
      isError: false,
    });
    expect(stage.log.after(0).at(-1)).toMatchObject({ actor: "alice", step: "inspect", ok: true });
    expect(
      await (await connect("bob")).callTool({ name: "step_done", arguments: {} })
    ).toMatchObject({ isError: true });
    await setStep(TEST_TOKENS.conductorToken, "alice", undefined);
    expect(await alice.callTool({ name: "step_done", arguments: {} })).toMatchObject({
      isError: true,
    });
  });
  it("ships the observation, flow and blackboard tools by default", async () => {
    stage = await startTestStage();
    const client = await connect("alice");
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "view_list",
      "view_snapshot",
      "view_screenshot",
      "view_text",
      "step_done",
      "step_blocked",
      "vars_set",
      "vars_get",
      "signal_send",
      "arm",
    ]);
    expect(await client.callTool({ name: "view_list", arguments: {} })).toMatchObject({
      isError: false,
    });
    expect(stage.log.after(0)).toEqual([
      expect.objectContaining({
        actor: "alice",
        by: "agent",
        kind: "action",
        tool: "view_list",
        args: {},
        ok: true,
        ms: expect.any(Number),
      }),
    ]);
  });

  it("audits malformed, unknown, disallowed and cross-actor calls exactly once", async () => {
    const adapter = surface();
    const observe = vi.spyOn(adapter.views, "observe");
    stage = await startTestStage({
      gateway: {
        surfaces: [adapter],
        permissions: { alice: ["view_text", "view_screenshot"], bob: ["view_text"] },
      },
    });
    const alice = await connect("alice");
    const bob = await connect("bob");
    expect((await bob.listTools()).tools.map((tool) => tool.name)).toEqual(["view_text"]);
    const calls = [
      { client: alice, name: "view_text", arguments: { view: 12 } },
      { client: alice, name: "view_text", arguments: { view: "web", actor: "bob" } },
      { client: alice, name: "missing_tool", arguments: {} },
      { client: bob, name: "view_text", arguments: { view: "web" } },
      { client: bob, name: "view_screenshot", arguments: { view: "web" } },
    ];
    for (const { client, ...call } of calls)
      expect(await client.callTool(call)).toMatchObject({ isError: true });
    expect(observe).not.toHaveBeenCalled();
    const events = stage.log.after(0);
    expect(events).toHaveLength(calls.length);
    expect(events.map((event) => event.actor)).toEqual(["alice", "alice", "alice", "bob", "bob"]);
    expect(
      events.every((event) => event.kind === "action" && !event.ok && event.by === "agent")
    ).toBe(true);
  });

  it("returns compact text and only the requested screenshot image", async () => {
    stage = await startTestStage({
      gateway: { surfaces: [surface()], currentStep: () => "inspect" },
    });
    const alice = await connect("alice");
    const text = await alice.callTool({ name: "view_text", arguments: { view: "web" } });
    expect(text.content).toEqual([
      { type: "text", text: expect.stringContaining('"text":"Hello"') },
    ]);
    const screenshot = await alice.callTool({
      name: "view_screenshot",
      arguments: { view: "web" },
    });
    expect(screenshot.content).toEqual([
      { type: "text", text: expect.any(String) },
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    ]);
    await alice.callTool({ name: "step_blocked", arguments: { reason: "Missing settings" } });
    expect(stage.log.after(0).at(-1)).toMatchObject({
      kind: "action",
      step: "inspect",
      tool: "step_blocked",
      ok: true,
      args: { reason: "Missing settings" },
    });
  });

  it("masks secret values in events, replies and errors while preserving argument keys", async () => {
    const adapter = surface();
    const execute = vi.fn(async (args: JsonObject) => ({
      data: { echo: args.text!, token: TEST_TOKENS.conductorToken },
    }));
    adapter.tools = [
      {
        name: "web_fill",
        scope: "view",
        description: "Fill",
        inputSchema: z.strictObject({ view: z.string(), text: z.string() }),
        execute,
      },
    ];
    stage = await startTestStage({
      gateway: {
        surfaces: [adapter],
        secrets: { password: "fixture-password" },
        permissions: { alice: ["web_fill", "view_text"] },
      },
    });
    const client = await connect("alice");
    const reply = await client.callTool({
      name: "web_fill",
      arguments: { view: "web", text: "{{secrets.password}}" },
    });
    expect(execute).toHaveBeenCalledWith(
      { view: "web", text: "fixture-password" },
      expect.objectContaining({ actor: "alice", view: "web" })
    );
    expect(JSON.stringify(reply)).toContain("***");
    await client.callTool({
      name: "view_text",
      arguments: { view: "web", [TEST_TOKENS.actorTokens.bob]: "fixture-password" },
    });
    adapter.views.text = async () => {
      throw new Error(`fixture-password ${TEST_TOKENS.conductorToken}`);
    };
    const failure = await client.callTool({ name: "view_text", arguments: { view: "web" } });
    expect(failure).toMatchObject({ isError: true });
    const stored = await readFile(stage.log.file, "utf8");
    for (const value of [
      "fixture-password",
      "{{secrets.password}}",
      TEST_TOKENS.conductorToken,
      ...Object.values(TEST_TOKENS.actorTokens),
    ]) {
      expect(JSON.stringify([reply, failure])).not.toContain(value);
      if (value !== TEST_TOKENS.actorTokens.bob) expect(stored).not.toContain(value);
    }
    const lines = stored
      .trim()
      .split("\n")
      .map((line) => runEventSchema.parse(JSON.parse(line)));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ beforeShot: "shots/test.png", shot: "shots/test.png" });
    expect(lines[1]).toMatchObject({
      args: { view: "web", [TEST_TOKENS.actorTokens.bob]: "***" },
    });
    expect(stored.split(TEST_TOKENS.actorTokens.bob)).toHaveLength(2);
    const fake = new FakeStage(new FakeClock());
    for (const { seq: _seq, t: _t, ...event } of lines) fake.append(event);
    const replayed = [];
    for await (const event of fake.events(0)) replayed.push(event);
    expect(replayed.map(({ seq: _seq, t: _t, ...event }) => event)).toEqual(
      lines.map(({ seq: _seq, t: _t, ...event }) => event)
    );
  });
  it("rejects large MCP calls without growing the event file or reply", async () => {
    stage = await startTestStage({ gateway: { currentStep: () => "inspect" } });
    const client = await connect("alice");
    for (const call of [
      { name: "step_blocked", arguments: { reason: "x".repeat(1_000_000) } },
      { name: "view_text", arguments: { view: "web", extra: "界".repeat(22_000) } },
      { name: "unknown_" + "x".repeat(100_000), arguments: {} },
    ]) {
      const reply = await client.callTool(call);
      expect(reply).toMatchObject({ isError: true });
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(500);
    }
    const stored = await readFile(stage.log.file, "utf8");
    expect(Buffer.byteLength(stored)).toBeLessThan(2_000);
    const events = stored
      .trim()
      .split("\n")
      .map((line) => runEventSchema.parse(JSON.parse(line)));
    expect(events).toHaveLength(3);
    expect(events.every((event) => event.kind === "action" && !event.ok)).toBe(true);
  });

  it("hides surface tools by default and supports input schemas with transforms", async () => {
    const adapter = surface();
    adapter.tools = [
      {
        name: "web_fill",
        description: "Fill",
        scope: "view",
        inputSchema: z.strictObject({
          view: z.string(),
          value: z.string().transform((value) => value + "!"),
        }),
        execute: async (args) => ({ data: args }),
      },
    ];
    stage = await startTestStage({ gateway: { surfaces: [adapter] } });
    const client = await connect("alice");
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain("web_fill");
    expect(
      await client.callTool({ name: "web_fill", arguments: { view: "web", value: "test" } })
    ).toMatchObject({ isError: true });
    await client.close();
    await stage.close();
    stage = await startTestStage({
      gateway: { surfaces: [adapter], permissions: { alice: ["web_fill"] } },
    });
    const allowed = await connect("alice");
    expect((await allowed.listTools()).tools.map((tool) => tool.name)).toEqual(["web_fill"]);
    const reply = await allowed.callTool({
      name: "web_fill",
      arguments: { view: "web", value: "test" },
    });
    expect(reply).toMatchObject({
      isError: false,
      content: [{ type: "text", text: expect.stringContaining('"value":"test!"') }],
    });
  });

  it("marks health as stopping and refuses further actions if event recording fails", async () => {
    const adapter = surface();
    const text = vi.spyOn(adapter.views, "text");
    stage = await startTestStage({ gateway: { surfaces: [adapter] } });
    const client = await connect("alice");
    vi.spyOn(stage.log, "append").mockImplementationOnce(() => {
      throw new Error("fixture-secret disk error");
    });
    await expect(
      client.callTool({ name: "view_text", arguments: { view: "web" } })
    ).rejects.toThrow(/^MCP error -32603: Event recording failed$/);
    expect(await (await fetch(`${stage.url}/health`)).json()).toMatchObject({ status: "stopping" });
    const response = await fetch(`${stage.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "view_text", arguments: { view: "web" } },
      }),
    });
    expect(response.status).toBe(503);
    const control = await fetch(`${stage.url}/views`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_TOKENS.conductorToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(control.status).toBe(503);
    expect(text).toHaveBeenCalledTimes(1);
  });
});

it("restricts discovery and dispatch using conductor-owned step levels", async () => {
  const adapter = surface();
  adapter.tools = ["web_click", "screen_click"].map((name) => ({
    name,
    description: name,
    scope: "view" as const,
    inputSchema: z.strictObject({ view: z.string() }),
    execute: async () => ({ data: {} }),
  }));
  const allowed = [
    "web_click",
    "screen_click",
    "view_snapshot",
    "view_text",
    "view_screenshot",
    "step_done",
  ];
  stage = await startTestStage({
    gateway: { surfaces: [adapter], permissions: { alice: allowed } },
  });
  const alice = await connect("alice");
  const setStep = (token: string, body: unknown) =>
    fetch(`${stage!.url}/actor/step`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const request = { actor: "alice", step: "canvas", level: "pixel" };
  expect((await setStep(TEST_TOKENS.actorTokens.alice, request)).status).toBe(403);
  expect((await setStep(TEST_TOKENS.conductorToken, { ...request, actor: "unknown" })).status).toBe(
    403
  );
  expect((await setStep(TEST_TOKENS.conductorToken, { ...request, level: "invalid" })).status).toBe(
    400
  );
  expect(await (await setStep(TEST_TOKENS.conductorToken, request)).json()).toEqual(request);
  expect((await alice.listTools()).tools.map((tool) => tool.name)).toEqual([
    "view_screenshot",
    "step_done",
    "screen_click",
  ]);
  for (const name of ["web_click", "view_snapshot", "view_text"])
    expect(await alice.callTool({ name, arguments: { view: "web" } })).toMatchObject({
      isError: true,
    });
  expect(await alice.callTool({ name: "screen_click", arguments: { view: "web" } })).toMatchObject({
    isError: false,
  });
  expect(stage.log.after(0).at(-1)).toMatchObject({
    kind: "action",
    step: "canvas",
    tool: "screen_click",
  });
  expect(await alice.callTool({ name: "step_done", arguments: {} })).toMatchObject({
    isError: false,
  });
  await setStep(TEST_TOKENS.conductorToken, { actor: "alice", step: "form", level: "semantic" });
  expect((await alice.listTools()).tools.map((tool) => tool.name)).toContain("web_click");
  expect(await alice.callTool({ name: "screen_click", arguments: { view: "web" } })).toMatchObject({
    isError: true,
  });
  await setStep(TEST_TOKENS.conductorToken, { actor: "alice", level: "hybrid" });
  expect(await alice.callTool({ name: "step_done", arguments: {} })).toMatchObject({
    isError: true,
  });
});

it("uses the same permission, actor isolation and audit pipeline for conductor tool batches", async () => {
  stage = await startTestStage({
    gateway: { surfaces: [surface()], permissions: { alice: ["view_text"], bob: ["view_text"] } },
  });
  const post = (path: string, body: unknown, token = TEST_TOKENS.conductorToken) =>
    fetch(`${stage!.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const calls = [
    { actor: "alice", tool: "view_text", args: { view: "web" } },
    { actor: "bob", tool: "view_text", args: { view: "web" } },
  ];
  expect((await post("/tools/execute", { calls }, TEST_TOKENS.actorTokens.alice)).status).toBe(403);
  await post("/actor/step", { actor: "alice", step: "read", level: "semantic" });
  const response = await post("/tools/execute", { calls });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    results: [
      { ok: true, data: { text: "Hello" } },
      { ok: false, error: { code: "forbidden" } },
    ],
  });
  const events = stage.log.after(0).filter((event) => event.kind === "action");
  expect(events).toHaveLength(2);
  expect(events.find((event) => event.actor === "alice")).toMatchObject({
    actor: "alice",
    step: "read",
    by: "program",
    ok: true,
  });
  expect(events.find((event) => event.actor === "bob")).toMatchObject({
    actor: "bob",
    by: "program",
    ok: false,
  });
  expect(
    (await post("/tools/execute", { calls: [{ ...calls[0], actor: "missing" }] })).status
  ).toBe(400);
});
