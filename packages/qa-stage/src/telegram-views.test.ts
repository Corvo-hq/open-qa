import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { compile, parseFlow, runFlow } from "@corvo/qa-engine";
import { FakeHooks, MemoryRunStore } from "@corvo/qa-engine/testing";
import { replayIndexSchema, telegramToolNames, discordToolNames } from "@corvo/qa-engine/protocol";
import { startStageServer, type RunningStage } from "./server";
import { stageConfigSchema } from "./config";
import { TestStageClient, TEST_TOKENS } from "./test-stage-client";
import { offlinePlayer } from "./replay-test-player";

let stage: RunningStage | undefined;
let website: Server | undefined;
let dir: string;
afterEach(async () => {
  await stage?.close();
  stage = undefined;
  await new Promise<void>((resolve) => (website ? website.close(() => resolve()) : resolve()));
  website = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});
it("runs Telegram, Discord and web views together and replays Telegram edits without tokens", async () => {
  dir = await mkdtemp(join(tmpdir(), "qa-telegram-"));
  const stageDir = join(dir, "stage");
  website = createServer((_req, res) => res.end("<h1>Incident details</h1>"));
  await new Promise<void>((resolve) => website!.listen(0, "127.0.0.1", resolve));
  const address = website.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const origin = `http://127.0.0.1:${address.port}`;
  const token = "123456:private-fixture-token";
  const updates: unknown[][] = [];
  let send429 = true;
  const message = (text: string) => ({
    message_id: 20,
    date: 1,
    chat: { id: -10, type: "supergroup" },
    from: { id: 2, username: "sample_bot" },
    text,
    entities: [{ type: "bold", offset: 0, length: 6 }],
    reply_markup: { inline_keyboard: [[{ text: "View incident", url: origin }]] },
  });
  stage = await startStageServer(
    stageConfigSchema.parse({
      dir: stageDir,
      port: 0,
      ...TEST_TOKENS,
      discord: { botToken: "private-discord-fixture-token" },
      page: {
        target: "dev",
        allowedOrigins: [origin],
        timeoutMs: 5000,
        permissions: {
          alice: [
            "view_list",
            "view_text",
            "view_snapshot",
            "view_screenshot",
            "web_click",
            ...telegramToolNames,
            ...discordToolNames,
          ],
        },
      },
    }),
    {
      discordFetch: async () => Response.json([]),
      telegram: {
        sleep: async () => {},
        fetch: vi.fn(async (url, init) => {
          const method = String(url).split("/").at(-1);
          if (method === "sendMessage" && send429) {
            send429 = false;
            return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 1 } });
          }
          return Response.json({
            ok: true,
            result:
              method === "getMe"
                ? { id: 1, username: "qa_bot" }
                : method === "getUpdates"
                  ? (updates.shift() ?? [])
                  : {
                      ...message(JSON.parse(String(init?.body)).text),
                      message_id: 10,
                      from: { id: 1, username: "qa_bot" },
                    },
          });
        }),
      },
    }
  );
  const stageUrl = stage.url;
  const control = new TestStageClient(stageUrl, TEST_TOKENS.conductorToken);
  const store = new MemoryRunStore();
  const plan = compile(
    parseFlow({
      key: "telegram.ask",
      name: "Ask Sample app",
      story: "Ask, wait for edits and open the answer",
      actors: { alice: { views: ["tg", "web", "chat"], lease: "qa-fixture" } },
      views: {
        tg: { surface: "telegram" },
        web: { surface: "web", start: "/" },
        chat: { surface: "discord", chat: "456" },
      },
      record: ["rrweb"],
      steps: [
        {
          id: "ask",
          do: "Mention Sample app, wait and open the incident",
          expect: [{ "web.visible": { view: "web", text: "Incident details" } }],
        },
      ],
    })
  );
  const result = await runFlow(plan, {
    executor: {
      provision: async () => ({
        endpoint: stageUrl,
        placement: "local-host",
        ...TEST_TOKENS,
        asyncDispose: async () => {},
      }),
    },
    placement: "local-host",
    connectStage: () => control,
    leases: {
      acquire: async (spec) => ({
        id: "fixture-lease",
        runId: spec.runId,
        actor: spec.actor,
        resources: { "qa-fixture": { username: "qa_bot", token, chatId: -10 } },
      }),
      release: async () => {},
    },
    hooks: new FakeHooks(),
    store,
    clock: { now: Date.now },
    ids: { next: (prefix) => `${prefix}-fixture` },
    target: { url: origin },
    brief: { qaMd: "Use the Telegram tools" },
    artifacts: () => ({ type: "directory", path: join(dir, "export") }),
    runtime: {
      id: "fixture",
      start: async () => ({
        close: async () => {},
        async *turn() {
          const client = new Client({ name: "telegram-test", version: "1" });
          await client.connect(
            new StreamableHTTPClientTransport(new URL(`${stageUrl}/mcp`), {
              requestInit: {
                headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}` },
              },
            })
          );
          try {
            const call = (name: string, args = {}) =>
              client.callTool({ name, arguments: { view: "tg", ...args } });
            expect((await call("discord_read", { view: "chat" })).isError).toBe(false);
            expect((await call("telegram_send", { text: "@sample_bot investigate" })).isError).toBe(
              false
            );
            updates.push([{ update_id: 1, message: message("Thinking…") }]);
            expect((await call("telegram_read")).isError).toBe(false);
            updates.push([
              { update_id: 2, edited_message: message(`Solved: database recovered ${token}`) },
            ]);
            expect(
              (await call("telegram_wait_for", { contains: "Solved", quiet: 0 })).isError
            ).toBe(false);
            expect(JSON.stringify(await call("view_snapshot"))).toContain(
              "Solved: database recovered ***"
            );
            expect(JSON.stringify(await call("web_click", { ref: "e1" }))).toContain(
              "read_only_view"
            );
            const list = JSON.stringify(
              await client.callTool({ name: "view_list", arguments: {} })
            );
            const listed = JSON.parse(list).content.find(
              (item: { type: string }) => item.type === "text"
            ).text as string;
            for (const view of ["tg", "web", "chat"])
              expect(listed.match(new RegExp(`"view":"${view}"`, "g"))).toHaveLength(1);
            expect(JSON.parse(list).content).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: "text",
                  text: expect.stringContaining('"view":"tg"'),
                }),
              ])
            );
            expect(
              await control.expect({
                actor: "alice",
                view: "tg",
                condition: { type: "telegram.message", contains: "Solved", from: "bot" },
              })
            ).toMatchObject({ passed: true });
            if (process.env.QA_TELEGRAM_SCREENSHOT) {
              const result = await call("view_screenshot");
              const image = result.content as { type: string; data?: string }[];
              const data = image.find((item) => item.type === "image")?.data;
              if (!data) throw new Error("Missing screenshot");
              await mkdir(dirname(process.env.QA_TELEGRAM_SCREENSHOT), { recursive: true });
              await writeFile(process.env.QA_TELEGRAM_SCREENSHOT, Buffer.from(data, "base64"));
            }
            expect(
              (await call("telegram_open_button", { text: "View incident", page: "web" })).isError
            ).toBe(false);
            expect(JSON.stringify(await call("view_text", { view: "web" }))).toContain(
              "Incident details"
            );
          } finally {
            await client.close();
          }
          yield { kind: "turn_end" as const, reason: "done" as const };
        },
      }),
    },
  });
  expect(result.verdict, JSON.stringify(result)).toBe("passed");
  expect(JSON.stringify(store.getRun(result.runId))).not.toContain(token);
  const recorded = await readFile(join(stageDir, "events.ndjson"), "utf8");
  expect(recorded).not.toContain(token);
  expect(recorded).toContain("retry_after=1s");
  expect(recorded).toContain("telegram_open_button");
  const index = replayIndexSchema.parse(
    JSON.parse(await readFile(join(stageDir, "views/tg/index.json"), "utf8"))
  );
  const blocks = await Promise.all(
    index.blocks.map(async (block) =>
      gunzipSync(await readFile(join(stageDir, "views/tg", block.path))).toString()
    )
  );
  expect(blocks.join("")).not.toContain(token);
  expect(blocks.join("")).toContain("Thinki");
  expect(blocks.join("")).toContain("Solved");
  const events = blocks.flatMap((block) =>
    block
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).event)
  );
  const replay = await offlinePlayer(stageDir, events);
  try {
    await expect
      .poll(() =>
        replay.page.frameLocator("iframe").getByText("Solved: database recovered ***").count()
      )
      .toBe(1);
    expect(replay.misses).toEqual([]);
  } finally {
    await replay.browser.close();
  }
});

it.each([
  ["getMe", 401, "unauthorized", "Unauthorized"],
  ["getChat", 400, "chat_not_found", "Bad Request: chat not found"],
  ["getUpdates", 409, "conflict_webhook_or_poller", "Conflict: another getUpdates request"],
] as const)(
  "returns a safe 502 env response when opening fails at %s",
  async (method, code, reason, description) => {
    dir = await mkdtemp(join(tmpdir(), "qa-telegram-open-error-"));
    const token = "123456:private-open-fixture-token";
    const api = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith(`/${method}`))
        return Response.json(
          { ok: false, error_code: code, description: `${description} ${token}` },
          { status: code }
        );
      return Response.json({ ok: true, result: { id: 1, username: "qa_bot" } });
    });
    stage = await startStageServer(
      stageConfigSchema.parse({
        dir,
        port: 0,
        ...TEST_TOKENS,
        page: { target: "dev", allowedOrigins: ["http://127.0.0.1"] },
      }),
      { telegram: { fetch: api } }
    );
    const response = await fetch(`${stage.url}/views`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_TOKENS.conductorToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        actor: "alice",
        view: "tg",
        type: "rendered",
        template: "telegram",
        telegram: { token, chatId: "@sample_bot" },
      }),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: { code: "env", message: `env: Telegram ${reason} (${code})` },
    });
    expect(stage.log.after(0)).toEqual([]);
  }
);
