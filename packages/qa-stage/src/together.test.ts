import { expect, it, vi } from "vitest";
import { z } from "zod";
import { FakeClock } from "@corvo/qa-engine/testing";
import { ToolGateway } from "./tool-gateway";
import type { ActorEventInput, ActorSession } from "./mcp";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import type { ViewDriver } from "./surface-adapter";

function fixture() {
  const clock = new FakeClock();
  const events: ActorEventInput[] = [];
  const execute = vi.fn(async () => ({ data: {} }));
  const gateway = new ToolGateway({
    clock,
    permissions: { alice: ["arm", "test_send"], bob: ["arm", "test_send"] },
  });
  gateway.register({
    name: "test_send",
    description: "Send",
    scope: "actor",
    inputSchema: z.strictObject({ text: z.string() }),
    execute,
  });
  const session = (actor: string): ActorSession => ({
    actor,
    emit: (event) => {
      events.push(event);
      return { ...event, actor, by: "agent", seq: events.length, t: clock.now() } as RunEvent;
    },
  });
  for (const actor of ["alice", "bob"])
    gateway.setStep({ actor, step: `send/${actor}`, level: "hybrid", barrier: "send" });
  const arm = (actor: string, tool = "test_send", args = { text: actor }) =>
    gateway.call(session(actor), "arm", { tool, args });
  return { gateway, execute, events, arm, clock, session };
}
it("validates arm without executing, rejects duplicates, and fires once", async () => {
  const f = fixture();
  expect(await f.arm("alice")).toMatchObject({ ok: true });
  expect(await f.arm("alice")).toMatchObject({ ok: false });
  expect(f.execute).not.toHaveBeenCalled();
  await expect(
    f.gateway.fire(
      { barrier: "send", actors: ["alice", "bob"] },
      {
        emit: () => {
          throw new Error("unused");
        },
        signal: new AbortController().signal,
      }
    )
  ).rejects.toThrow(/bob/);
  expect(await f.arm("bob")).toMatchObject({ ok: true });
  const emit = vi.fn((event) => event as RunEvent);
  expect(
    await f.gateway.fire(
      { barrier: "send", actors: ["alice", "bob"] },
      { emit, signal: new AbortController().signal }
    )
  ).toMatchObject({
    maxSkewMs: 0,
    actions: [
      { actor: "alice", ok: true },
      { actor: "bob", ok: true },
    ],
  });
  expect(f.execute).toHaveBeenCalledTimes(2);
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "together_fired", maxSkewMs: 0 })
  );
  await expect(
    f.gateway.fire(
      { barrier: "send", actors: ["alice", "bob"] },
      { emit, signal: new AbortController().signal }
    )
  ).rejects.toThrow();
});
it("rejects nested arm, forbidden commands and invalid payloads without saving them", async () => {
  const f = fixture();
  expect(await f.arm("alice", "arm")).toMatchObject({ ok: false });
  expect(await f.arm("alice", "unknown_tool")).toMatchObject({ ok: false });
  expect(await f.arm("alice", "test_send", { text: 1 } as never)).toMatchObject({ ok: false });
  expect(await f.arm("alice")).toMatchObject({ ok: true });
  expect(f.execute).not.toHaveBeenCalled();
});
it("tells an agent that armed an MCP-qualified name which bare name to use", async () => {
  const f = fixture();
  f.gateway.register({
    name: "test_secret",
    description: "Not permitted",
    scope: "actor",
    inputSchema: z.strictObject({}),
    execute: f.execute,
  });
  for (const tool of ["mcp__qa__test_send", "mcp__qa.test_send"])
    expect(await f.arm("alice", tool)).toMatchObject({
      ok: false,
      error: { message: 'Arm takes the bare command name: use "test_send"' },
    });
  for (const tool of [
    "mcp__qa__unknown_tool",
    "mcp__qa__step_done",
    "mcp__qa__test_secret",
    "mcp__other__test_send",
  ])
    expect(await f.arm("alice", tool)).toMatchObject({
      ok: false,
      error: { message: "Tool is not available to this actor" },
    });
  expect(await f.arm("alice", "test_send")).toMatchObject({ ok: true });
  expect(f.execute).not.toHaveBeenCalled();
});
it("invalidates a saved command when the conductor changes the step", async () => {
  const f = fixture();
  await f.arm("alice");
  await f.arm("bob");
  f.gateway.setStep({ actor: "alice", step: "next", level: "hybrid" });
  await expect(
    f.gateway.fire(
      { barrier: "send", actors: ["alice", "bob"] },
      { emit: vi.fn(), signal: new AbortController().signal }
    )
  ).rejects.toThrow(/alice/);
  expect(f.execute).not.toHaveBeenCalled();
});

it("warns about skew without turning successful actions into failures", async () => {
  const f = fixture();
  await f.arm("alice");
  await f.arm("bob");
  f.execute.mockImplementationOnce(async () => {
    f.clock.advance(101);
    return { data: {} };
  });
  const emit = vi.fn((event) => event as RunEvent);
  const result = await f.gateway.fire(
    { barrier: "send", actors: ["alice", "bob"] },
    { emit, signal: new AbortController().signal }
  );
  expect(result).toMatchObject({
    maxSkewMs: 101,
    actions: [
      { startedAt: 0, ok: true },
      { startedAt: 101, ok: true },
    ],
  });
  expect(emit).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "together_warning", maxSkewMs: 101 })
  );
});
it("claims commands before an overlapping fire and blocks direct actions after arm", async () => {
  const f = fixture();
  await f.arm("alice");
  await f.arm("bob");
  expect(
    await f.gateway.call(f.session("alice"), "test_send", { text: "duplicate" })
  ).toMatchObject({ ok: false, error: { code: "already_armed" } });
  const context = {
    emit: vi.fn((event) => event as RunEvent),
    signal: new AbortController().signal,
  };
  const first = f.gateway.fire({ barrier: "send", actors: ["alice", "bob"] }, context);
  await expect(
    f.gateway.fire({ barrier: "send", actors: ["alice", "bob"] }, context)
  ).rejects.toThrow(/armed/);
  await first;
  expect(f.execute).toHaveBeenCalledTimes(2);
});
it("never fires an aborted batch or a subset of the current participants", async () => {
  const f = fixture();
  await f.arm("alice");
  await f.arm("bob");
  const controller = new AbortController();
  const context = { emit: vi.fn(), signal: controller.signal };
  await expect(f.gateway.fire({ barrier: "send", actors: ["alice"] }, context)).rejects.toThrow(
    /every/
  );
  controller.abort();
  await expect(
    f.gateway.fire({ barrier: "send", actors: ["alice", "bob"] }, context)
  ).rejects.toThrow();
  expect(f.execute).not.toHaveBeenCalled();
});

function viewFixture(secrets = { password: "private-password" }) {
  const events: ActorEventInput[] = [];
  const execute = vi.fn(async () => ({ data: {} }));
  const views: ViewDriver = {
    list: () => [
      { actor: "alice", view: "a", type: "page", url: "https://example.com" },
      { actor: "bob", view: "b", type: "page", url: "https://example.com" },
      { actor: "alice", view: "mail", type: "rendered", url: "https://example.com/rendered" },
    ],
    observe: vi.fn(async () => ({
      shot: "shot.png",
      thumbnail: new Uint8Array([0]),
      fingerprint: "0",
    })),
    snapshot: async () => "",
    text: async () => "",
    screenshot: async () => ({ data: "", mimeType: "image/png" }),
  };
  const gateway = new ToolGateway({
    clock: new FakeClock(),
    secrets,
    permissions: { alice: ["arm", "web_send"], bob: ["arm", "web_send"] },
    surfaces: [
      {
        name: "web",
        views,
        tools: [
          {
            name: "web_send",
            description: "Send",
            scope: "view",
            inputSchema: z.strictObject({ view: z.string(), text: z.string() }),
            execute,
          },
        ],
      },
    ],
  });
  const session = (actor: string): ActorSession => ({
    actor,
    emit: (event) => {
      events.push(event);
      return event as RunEvent;
    },
  });
  for (const actor of ["alice", "bob"])
    gateway.setStep({ actor, step: `send/${actor}`, barrier: "send", level: "semantic" });
  const arm = (actor: string, view: string, text = "Send") =>
    gateway.call(session(actor), "arm", { tool: "web_send", args: { view, text } });
  const fire = () =>
    gateway.fire(
      { barrier: "send", actors: ["alice", "bob"] },
      {
        emit: (event) => {
          events.push(event);
          return event as RunEvent;
        },
        signal: new AbortController().signal,
      }
    );
  return { gateway, views, execute, events, arm, fire };
}
it("applies ownership, rendered-view, level and secret checks before saving arm", async () => {
  const f = viewFixture();
  expect(await f.arm("alice", "b")).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(await f.arm("alice", "mail")).toMatchObject({
    ok: false,
    error: { code: "read_only_view" },
  });
  expect(await f.arm("alice", "a", "{{secrets.missing}}")).toMatchObject({
    ok: false,
    error: { code: "unknown_secret" },
  });
  f.gateway.setStep({ actor: "alice", step: "send/alice", barrier: "send", level: "pixel" });
  expect(await f.arm("alice", "a")).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(f.execute).not.toHaveBeenCalled();
});
it("waits for every before-observation, resolves secrets only inside stage and masks audit events", async () => {
  const f = viewFixture();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.views.observe;
  let observed = 0;
  f.views.observe = vi.fn(async (view, context) => {
    observed++;
    if (view === "b") await waiting;
    return original(view, context);
  });
  await f.arm("alice", "a", "{{secrets.password}}");
  await f.arm("bob", "b");
  const fired = f.fire();
  await expect.poll(() => observed).toBe(2);
  expect(f.execute).not.toHaveBeenCalled();
  release();
  expect((await fired).actions.every((action) => action.ok)).toBe(true);
  expect(f.execute).toHaveBeenCalledWith(
    { view: "a", text: "private-password" },
    expect.anything()
  );
  expect(JSON.stringify(f.events)).not.toContain("private-password");
});
it("resolves saved secret references once without interpreting the secret's contents", async () => {
  const f = viewFixture({ password: "{{secrets.literal}}" });
  expect(await f.arm("alice", "a", "{{secrets.password}}")).toMatchObject({ ok: true });
  expect(await f.arm("bob", "b")).toMatchObject({ ok: true });
  expect((await f.fire()).actions.every((action) => action.ok)).toBe(true);
  expect(f.execute).toHaveBeenCalledWith(
    { view: "a", text: "{{secrets.literal}}" },
    expect.anything()
  );
  expect(JSON.stringify(f.events)).not.toContain("{{secrets.literal}}");
});
it("abandons the whole batch if a step changes during before-observation", async () => {
  const f = viewFixture();
  f.views.observe = async () => {
    f.gateway.setStep({ actor: "alice", step: "next", level: "semantic" });
    return { shot: "shot.png", thumbnail: new Uint8Array([0]), fingerprint: "0" };
  };
  await f.arm("alice", "a");
  await f.arm("bob", "b");
  expect((await f.fire()).actions).toMatchObject([{ ok: false }, { ok: false }]);
  expect(f.execute).not.toHaveBeenCalled();
});
it("abandons the whole batch when an observation fails before release", async () => {
  const f = viewFixture();
  f.views.observe = async () => {
    throw new Error("unavailable");
  };
  await f.arm("alice", "a");
  await f.arm("bob", "b");
  expect((await f.fire()).actions).toMatchObject([{ ok: false }, { ok: false }]);
  expect(f.execute).not.toHaveBeenCalled();
});
