import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { compile, parseFlow, runFlow } from "@corvo/qa-engine";
import {
  FakeExecutor,
  FakeHooks,
  MemoryRunStore,
  ScriptedRuntime,
  ScriptedSession,
} from "@corvo/qa-engine/testing";
import {
  discordToolNames,
  pageToolNames,
  replayEventSchema,
  replayIndexSchema,
} from "@corvo/qa-engine/protocol";
import { DiscordApi, DiscordObserverError } from "./discord-api";
import { PageViews } from "./page-views";
import { offlinePlayer } from "./replay-test-player";
import { stageConfigSchema } from "./config";
import { startStageServer, type RunningStage } from "./server";
import { TestStageClient, TEST_TOKENS } from "./test-stage-client";

let stage: RunningStage | undefined;
let website: Server | undefined;
let dir: string;
let artifactDir: string;
const clients: Client[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await stage?.close();
  website?.closeAllConnections();
  await new Promise<void>((resolve) => (website ? website.close(() => resolve()) : resolve()));
  if (dir) await rm(dir, { recursive: true, force: true });
  if (artifactDir) await rm(artifactDir, { recursive: true, force: true });
});
async function fixture(outside = false, open = true) {
  dir = await mkdtemp(join(tmpdir(), "qa-discord-"));
  website = createServer((request, response) => {
    expect(request.headers.authorization).toBeUndefined();
    response.end("<!doctype html><h1>Report destination</h1>");
  });
  await new Promise<void>((resolve) => website!.listen(0, "127.0.0.1", resolve));
  const address = website.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const origin = `http://127.0.0.1:${address.port}`;
  const messages = JSON.parse(
    await readFile(new URL("./fixtures/discord-messages.json", import.meta.url), "utf8")
  );
  messages[0].components[0].components[0].url = outside
    ? "https://denied.example/report"
    : `${origin}/report`;
  messages[0].content += " fake-observer-token fake-extra-secret";
  let reads = 0;
  const transport = vi.fn<typeof fetch>(async () => Response.json(++reads === 1 ? [] : messages));
  stage = await startStageServer(
    stageConfigSchema.parse({
      dir,
      port: 0,
      ...TEST_TOKENS,
      discord: { botToken: "fake-observer-token" },
      page: {
        target: "dev",
        allowedOrigins: [origin],
        timeoutMs: 5000,
        permissions: {
          alice: [...pageToolNames, ...discordToolNames],
          bob: [...pageToolNames],
        },
      },
    }),
    { discordFetch: transport, redactions: ["fake-extra-secret"] }
  );
  const control = new TestStageClient(stage.url, TEST_TOKENS.conductorToken);
  if (open)
    await control.openView({
      actor: "alice",
      view: "chat",
      type: "rendered",
      template: "chat",
      source: { surface: "discord", channel: "456" },
    });
  if (open) await control.openView({ actor: "alice", view: "web", type: "page", url: origin });
  return { control, origin, transport, messages };
}
async function actor(name: keyof typeof TEST_TOKENS.actorTokens = "alice") {
  const client = new Client({ name: "discord-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${stage!.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens[name]}` } },
    })
  );
  clients.push(client);
  return client;
}
it("waits for a fixture card, records its content/buttons, opens its URL and passes a web expectation", async () => {
  const { control, origin, transport } = await fixture();
  await control.recordStart({ views: ["chat"] });
  const alice = await actor();
  const waited = await alice.callTool({
    name: "discord_wait_for",
    arguments: {
      view: "chat",
      contains: "qa-marker",
      embed_title: "Recovered",
      has_button: "Open report",
      within: "5s",
    },
  });
  expect(waited.isError).toBe(false);
  expect(JSON.stringify(waited)).toContain("Recovered");
  expect(JSON.stringify(waited)).not.toContain("fake-observer-token");
  expect(
    (
      await control.expect({
        actor: "alice",
        view: "chat",
        condition: {
          type: "discord.message",
          contains: "qa-marker",
          embed_title: "Recovered",
          has_button: "Open report",
          within: "2s",
        },
      })
    ).passed
  ).toBe(true);
  const snapshot = await alice.callTool({ name: "view_snapshot", arguments: { view: "chat" } });
  expect(JSON.stringify(snapshot)).toContain("Recovered");
  expect(JSON.stringify(snapshot)).toContain("Open report");
  if (process.env.QA_DISCORD_SCREENSHOT) {
    const shot = CallToolResultSchema.parse(
      await alice.callTool({ name: "view_screenshot", arguments: { view: "chat" } })
    );
    const image = shot.content.find((item) => item.type === "image");
    if (image?.type !== "image") throw new Error("Missing screenshot");
    await writeFile(process.env.QA_DISCORD_SCREENSHOT, Buffer.from(image.data, "base64"));
  }
  for (const [name, args] of [
    ["web_click", { ref: "e1" }],
    ["screen_click", { x: 10, y: 10 }],
  ] as const) {
    expect(
      JSON.stringify(await alice.callTool({ name, arguments: { view: "chat", ...args } }))
    ).toContain("read_only_view");
  }
  expect(
    (
      await alice.callTool({
        name: "discord_open_button",
        arguments: { view: "web", sourceView: "chat", message: "123", label: "Stop" },
      })
    ).isError
  ).toBe(true);
  expect(
    (
      await alice.callTool({
        name: "discord_open_button",
        arguments: { view: "web", sourceView: "chat", message: "123", label: "Open report" },
      })
    ).isError
  ).toBe(false);
  expect(
    (
      await control.expect({
        actor: "alice",
        view: "web",
        condition: { type: "web.url", matches: `${origin}/report` },
      })
    ).passed
  ).toBe(true);
  expect(
    (
      await control.expect({
        actor: "alice",
        view: "web",
        condition: { type: "web.visible", text: "Report destination" },
      })
    ).passed
  ).toBe(true);
  const bob = await actor("bob");
  expect((await bob.callTool({ name: "discord_read", arguments: { view: "chat" } })).isError).toBe(
    true
  );
  await control.openView({ actor: "bob", view: "bob-web", type: "page", url: origin });
  expect(
    (
      await bob.callTool({
        name: "discord_open_button",
        arguments: { view: "bob-web", sourceView: "chat", message: "123", label: "Open report" },
      })
    ).isError
  ).toBe(true);
  await control.recordStop({ views: "all" });
  const index = replayIndexSchema.parse(
    JSON.parse(await readFile(join(dir, "views/chat/index.json"), "utf8"))
  );
  const events = (
    await Promise.all(
      index.blocks.map(async (block) =>
        gunzipSync(await readFile(join(dir, "views/chat", block.path)))
          .toString("utf8")
          .trim()
          .split("\n")
          .map((line) => replayEventSchema.parse(JSON.parse(line)).event)
      )
    )
  ).flat();
  expect(JSON.stringify(events)).not.toContain("fake-observer-token");
  const replay = await offlinePlayer(dir, events);
  try {
    const frame = replay.page.frameLocator("iframe");
    await expect.poll(() => frame.getByRole("heading", { name: "Recovered" }).count()).toBe(1);
    expect(await frame.getByRole("button", { name: "Open report" }).isDisabled()).toBe(true);
    expect(replay.misses).toEqual([]);
    const dom = await frame.locator("body").innerText();
    expect(dom).not.toContain("fake-observer-token");
    expect(dom).not.toContain("fake-extra-secret");
    expect(dom).toContain("***");
  } finally {
    await replay.browser.close();
  }
  expect(await readFile(join(dir, "events.ndjson"), "utf8")).not.toContain("fake-observer-token");
  expect(transport).toHaveBeenCalledTimes(2);
}, 30000);
it("rejects mismatched condition channels, arbitrary input fields, and URL destinations outside the web policy", async () => {
  const { control, origin } = await fixture(true);
  expect(
    (
      await control.expect({
        actor: "alice",
        view: "chat",
        condition: { type: "discord.message", channel: "999" },
      })
    ).evidence.invalid
  ).toBe(true);
  const alice = await actor();
  expect(
    (await alice.callTool({ name: "discord_read", arguments: { view: "chat", channel: "999" } }))
      .isError
  ).toBe(true);
  expect(
    (
      await alice.callTool({
        name: "discord_wait_for",
        arguments: { view: "chat", contains: "qa-marker", within: "5s" },
      })
    ).isError
  ).toBe(false);
  expect(
    (
      await alice.callTool({
        name: "discord_open_button",
        arguments: { view: "web", sourceView: "chat", message: "123", label: "Open report" },
      })
    ).isError
  ).toBe(true);
  await control.openView({ actor: "bob", view: "bob-web", type: "page", url: origin });
  expect(
    (
      await alice.callTool({
        name: "discord_open_button",
        arguments: { view: "bob-web", sourceView: "chat", message: "123", label: "Open report" },
      })
    ).isError
  ).toBe(true);
}, 20000);

it.each([false, true])(
  "runs a compiled flow through the real stage (multiple lanes: %s)",
  async (multiple) => {
    const { control, origin } = await fixture(false, false);
    const alice = await actor();
    const web = multiple ? "alice.web" : "web";
    const opened = vi.spyOn(control, "openView");
    if (multiple) {
      const bob = await actor("bob");
      expect((await bob.listTools()).tools.map((tool) => tool.name)).not.toContain("discord_read");
      const denied = await bob.callTool({ name: "discord_read", arguments: { view: "chat" } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).toContain("forbidden");
    }
    const runtime = new ScriptedRuntime(
      [
        [
          {
            kind: "tool_call",
            id: "read",
            tool: "discord_wait_for",
            args: { view: "chat", contains: "qa-marker", within: "5s" },
          },
          { kind: "turn_end", reason: "done" },
        ],
        [
          {
            kind: "tool_call",
            id: "open",
            tool: "discord_open_button",
            args: { view: web, sourceView: "chat", message: "123", label: "Open report" },
          },
          { kind: "turn_end", reason: "done" },
        ],
      ],
      async (call) => {
        const result = await alice.callTool({ name: call.tool, arguments: call.args });
        expect(result.isError).toBe(false);
        const content = result.content as { type: string; text?: string }[];
        return JSON.parse(content.find((part) => part.type === "text")!.text!);
      }
    );
    const plan = compile(
      parseFlow({
        key: "discord-fixture",
        name: "Observe Discord",
        story: "Read the card and open its report",
        record: ["rrweb"],
        actors: {
          alice: { views: ["chat", "web"] },
          ...(multiple ? { bob: { views: ["web"] } } : {}),
        },
        views: {
          chat: { surface: "discord", chat: "456" },
          web: { surface: "web", start: "/" },
        },
        steps: [
          {
            actor: "alice",
            do: "Use discord_wait_for to read the card",
            expect: [
              {
                "discord.message": {
                  contains: "qa-marker",
                  embed_title: "Recovered",
                  has_button: "Open report",
                  within: "2s",
                },
              },
            ],
          },
          {
            actor: "alice",
            do: "Use discord_open_button to open the report",
            expect: [
              { "web.visible": { text: "Report destination" } },
              { "web.url": { matches: "/report" } },
            ],
          },
          ...(multiple
            ? [
                {
                  actor: "bob",
                  do: "Read own page",
                  expect: [{ "web.visible": { text: "Report destination" } }],
                },
              ]
            : []),
        ],
      })
    );
    artifactDir = await mkdtemp(join(tmpdir(), "qa-discord-artifacts-"));
    const store = new MemoryRunStore();
    const result = await runFlow(plan, {
      executor: new FakeExecutor(),
      placement: "local-host",
      connectStage: () => control,
      leases: {
        acquire: async (spec) => ({
          id: "fixture-lease",
          runId: spec.runId,
          actor: spec.actor,
          resources: {},
        }),
        release: async () => {},
      },
      runtime: {
        id: runtime.id,
        start: (options, signal) =>
          options.actor === "bob"
            ? Promise.resolve(new ScriptedSession([[{ kind: "turn_end", reason: "done" }]]))
            : runtime.start(options, signal),
      },
      hooks: new FakeHooks(),
      store,
      clock: { now: () => performance.now() },
      ids: { next: (prefix) => `${prefix}-fixture` },
      target: { url: origin },
      brief: { qaMd: "Use only supplied tools" },
      artifacts: () => ({ type: "directory", path: artifactDir }),
      eventGraceMs: 100,
    });
    expect(result.verdict, store.getRun(result.runId)?.result?.reason).toBe("passed");
    if (multiple)
      expect(opened.mock.calls.map(([request]) => request)).toEqual([
        {
          actor: "alice",
          view: "chat",
          type: "rendered",
          template: "chat",
          source: { surface: "discord", channel: "456" },
        },
        { actor: "alice", view: "alice.web", type: "page", url: `${origin}/` },
        { actor: "bob", view: "bob.web", type: "page", url: `${origin}/` },
      ]);
    expect(await readFile(join(dir, "events.ndjson"), "utf8")).toContain("discord.message");
  },
  30000
);

it("refreshes unchanged messages without replacing the rendered DOM", async () => {
  const { transport, messages } = await fixture();
  transport.mockImplementation(async () => Response.json(messages));
  const render = vi.spyOn(PageViews.prototype, "render");
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const alice = await actor();
  const read = () => alice.callTool({ name: "discord_read", arguments: { view: "chat" } });
  expect((await read()).isError).toBe(false);
  now.mockReturnValue(Date.now() + 1100);
  expect((await read()).isError).toBe(false);
  expect(transport).toHaveBeenCalledTimes(2);
  expect(render).toHaveBeenCalledTimes(1);
  messages[0].content += " Updated";
  now.mockReturnValue(Date.now() + 1100);
  expect((await read()).isError).toBe(false);
  expect(render).toHaveBeenCalledTimes(2);
});
it.each([401, 403, 503, "network"] as const)(
  "classifies Discord infrastructure failure %s through MCP and the expect API",
  async (status) => {
    const { control, transport } = await fixture();
    transport.mockImplementation(async () => {
      if (status === "network") throw new Error("fake-observer-token upstream failure");
      return new Response("fake-observer-token upstream failure", { status });
    });
    const code = status === 401 || status === 403 ? "discord_forbidden" : "discord_unavailable";
    const alice = await actor();
    const result = await alice.callTool({ name: "discord_read", arguments: { view: "chat" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain(code);
    expect(JSON.stringify(result)).not.toContain("fake-observer-token");
    await expect(
      control.expect({
        actor: "alice",
        view: "chat",
        condition: { type: "discord.message", contains: "missing" },
      })
    ).rejects.toThrow(code);
    const events = await readFile(join(dir, "events.ndjson"), "utf8");
    expect(events).not.toContain('"kind":"expect_result"');
    expect(events).not.toContain("fake-observer-token");
    await control.closeView({ view: "chat" });
    await control.closeView({ view: "web" });
    const plan = compile(
      parseFlow({
        key: "discord-infrastructure",
        name: "Infrastructure failure",
        story: "Read a card",
        record: [],
        actors: { alice: { views: ["chat"] } },
        views: { chat: { surface: "discord", chat: "456" } },
        steps: [{ expect: [{ "discord.message": { contains: "missing" } }] }],
      })
    );
    artifactDir = await mkdtemp(join(tmpdir(), "qa-discord-artifacts-"));
    const run = await runFlow(plan, {
      executor: new FakeExecutor(),
      placement: "local-host",
      connectStage: () => control,
      leases: {
        acquire: async (spec) => ({
          id: "fixture",
          runId: spec.runId,
          actor: spec.actor,
          resources: {},
        }),
        release: async () => {},
      },
      runtime: new ScriptedRuntime([]),
      hooks: new FakeHooks(),
      store: new MemoryRunStore(),
      clock: { now: () => performance.now() },
      ids: { next: (prefix) => `${prefix}-failure` },
      target: { url: "http://localhost" },
      brief: { qaMd: "Use only supplied tools" },
      artifacts: () => ({ type: "directory", path: artifactDir }),
      eventGraceMs: 100,
    });
    expect(run.verdict).toBe("error");
  }
);
it.each(["poll", "fetch", "fractional"])(
  "returns a distinct wait timeout during %s",
  async (phase) => {
    const { transport } = await fixture();
    transport.mockImplementation(async (_url, options) => {
      if (phase === "fetch") {
        await new Promise<void>((_resolve, reject) => {
          const signal = options!.signal!;
          signal.throwIfAborted();
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return Response.json([]);
    });
    const alice = await actor();
    const result = await alice.callTool({
      name: "discord_wait_for",
      arguments: {
        view: "chat",
        contains: "missing",
        within: phase === "fractional" ? "1.5ms" : "30ms",
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("discord_timeout");
    expect(JSON.stringify(result)).toContain("Discord message was not found within the deadline");
  }
);
it("does not send another request during the Discord rate-limit cooldown", async () => {
  const { transport } = await fixture();
  transport.mockImplementation(
    async () =>
      new Response("fake-observer-token", {
        status: 429,
        headers: { "retry-after": "10" },
      })
  );
  const alice = await actor();
  const result = await alice.callTool({ name: "discord_read", arguments: { view: "chat" } });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain("discord_rate_limited");
  const waited = await alice.callTool({
    name: "discord_wait_for",
    arguments: { view: "chat", contains: "missing", within: "30ms" },
  });
  expect(waited.isError).toBe(true);
  expect(JSON.stringify(waited)).toContain("discord_timeout");
  expect(transport).toHaveBeenCalledTimes(1);
});

it.each(
  (["expect", "wait"] as const).flatMap((mode) =>
    ([503, "network", 429, "timeout"] as const).map((failure) => ({ mode, failure }))
  )
)("recovers from $failure during $mode within its deadline", async ({ mode, failure }) => {
  const { control, transport, messages } = await fixture();
  transport.mockImplementation(async () => Response.json(messages));
  const started = performance.now();
  if (failure === "timeout") {
    vi.spyOn(DiscordApi.prototype, "read").mockRejectedValueOnce(
      new DiscordObserverError("discord_timeout")
    );
  } else if (failure === "network") {
    transport.mockRejectedValueOnce(new Error("fake-observer-token upstream failure"));
  } else {
    transport.mockResolvedValueOnce(
      new Response(null, {
        status: failure,
        headers: { "retry-after": "0.05" },
      })
    );
  }
  if (mode === "expect") {
    expect(
      (
        await control.expect({
          actor: "alice",
          view: "chat",
          condition: { type: "discord.message", contains: "qa-marker", within: "3s" },
        })
      ).passed
    ).toBe(true);
  } else {
    const alice = await actor();
    expect(
      (
        await alice.callTool({
          name: "discord_wait_for",
          arguments: {
            view: "chat",
            contains: "qa-marker",
            within: "3s",
          },
        })
      ).isError
    ).toBe(false);
  }
  expect(transport).toHaveBeenCalledTimes(failure === "timeout" ? 1 : 2);
  if (failure === 429) expect(performance.now() - started).toBeGreaterThanOrEqual(50);
});
it.each(
  (["expect", "wait"] as const).flatMap((mode) =>
    ([503, 429, "timeout", 403, "invalid"] as const).map((failure) => ({ mode, failure }))
  )
)(
  "preserves $failure at the $mode deadline without product failure events",
  async ({ mode, failure }) => {
    const { control, transport } = await fixture();
    if (failure === "timeout") {
      vi.spyOn(DiscordApi.prototype, "read").mockRejectedValue(
        new DiscordObserverError("discord_timeout")
      );
    } else {
      transport.mockImplementation(async () =>
        failure === "invalid"
          ? Response.json({ invalid: true })
          : new Response(null, { status: failure, headers: { "retry-after": "10" } })
      );
    }
    const code =
      failure === 429
        ? "discord_rate_limited"
        : failure === 403
          ? "discord_forbidden"
          : failure === "invalid"
            ? "discord_invalid_response"
            : failure === "timeout"
              ? "discord_timeout"
              : "discord_unavailable";
    if (mode === "expect") {
      await expect(
        control.expect({
          actor: "alice",
          view: "chat",
          condition: { type: "discord.message", contains: "missing", within: "120ms" },
        })
      ).rejects.toThrow(code);
    } else {
      const alice = await actor();
      const result = await alice.callTool({
        name: "discord_wait_for",
        arguments: {
          view: "chat",
          contains: "missing",
          within: "120ms",
        },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain(code);
    }
    if ([403, 429, "invalid"].includes(failure)) expect(transport).toHaveBeenCalledTimes(1);
    const events = await readFile(join(dir, "events.ndjson"), "utf8");
    expect(events).not.toContain('"kind":"expect_result"');
    expect(events).not.toContain("fake-observer-token");
  }
);
it.each(["30ms", "1.5ms"])(
  "bounds an in-flight expect read by %s and retains the chat view",
  async (within) => {
    const { control, transport } = await fixture();
    transport.mockImplementation(async (_url, options) => {
      await new Promise<void>((_resolve, reject) => {
        const signal = options!.signal!;
        signal.throwIfAborted();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return Response.json([]);
    });
    await expect(
      control.expect({
        actor: "alice",
        view: "chat",
        condition: { type: "discord.message", contains: "missing", within },
      })
    ).rejects.toThrow("discord_timeout");
    expect(transport).toHaveBeenCalledTimes(1);
    const alice = await actor();
    expect((await alice.listTools()).tools.map((tool) => tool.name)).toContain("discord_read");
    expect((await alice.callTool({ name: "view_text", arguments: { view: "chat" } })).isError).toBe(
      false
    );
  }
);
