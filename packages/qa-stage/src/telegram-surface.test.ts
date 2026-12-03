import { FakeClock, FakeStage } from "@corvo/qa-engine/testing";
import { ToolGateway } from "./tool-gateway";
import type { TelegramMessage } from "./telegram-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  OpenViewResponse,
  RenderViewRequest,
  JsonObject,
  ReplayRequest,
} from "@corvo/qa-engine/protocol";
import { StageError, type DriverContext } from "./drivers";
import type { ViewDriver, ToolContext } from "./surface-adapter";
import { TelegramSurface } from "./telegram-surface";
import { messageHtml, messagePlain } from "./telegram-markup";

const token = "123456:fake-secret";
const message = (id: number, text: string) => ({
  message_id: id,
  date: 1,
  chat: { id: -10, type: "supergroup" },
  from: { id: 2, username: "sample_bot" },
  text,
});
function fixture() {
  const closeView = vi.fn(async (_request: { view: string }, _context: DriverContext) => ({
    view: "tg",
    closed: true as const,
  }));
  const updates: unknown[][] = [];
  const requests: { method: string; body: Record<string, unknown> }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init?.body));
    requests.push({ method, body });
    if (method === "sendMessage" && String(body.chat_id).startsWith("@"))
      return Response.json(
        { ok: false, error_code: 400, description: "Bad Request: chat not found" },
        { status: 400 }
      );
    return Response.json({
      ok: true,
      result:
        method === "getMe"
          ? { id: 1, username: "qa_bot" }
          : method === "getChat"
            ? { id: -10, type: "private" }
            : method === "getUpdates"
              ? (updates.shift() ?? [])
              : { ...message(10, body.text), from: { id: 1, username: "qa_bot" } },
    });
  });
  const list: OpenViewResponse[] = [
    { actor: "alice", view: "page", url: "https://example.test", type: "page" },
    { actor: "bob", view: "foreign", url: "https://example.test", type: "page" },
  ];
  const pages: ViewDriver = {
    list: () => list,
    observe: vi.fn(),
    screenshot: vi.fn(),
    snapshot: vi.fn(),
    text: vi.fn(),
  };
  const renders: RenderViewRequest[] = [];
  const navigate = vi.fn(async () => {});
  const surface = new TelegramSurface(
    pages,
    async (request) => {
      renders.push(structuredClone(request));
      return { view: request.view, rendered: true };
    },
    async (request) => {
      const response = {
        actor: request.actor,
        view: request.view,
        type: request.type === "page" ? ("page" as const) : ("rendered" as const),
        url: "http://stage.test/rendered",
      };
      list.push(response);
      return response;
    },
    { fetch, navigate, closeView, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }
  );
  const abort = new AbortController();
  const context: DriverContext = { signal: abort.signal, emit: vi.fn() };
  const toolContext: ToolContext = { actor: "alice", signal: context.signal, emit: context.emit };
  const open = (chatId: string | number = -10) =>
    surface.open(
      {
        actor: "alice",
        view: "tg",
        type: "rendered",
        template: "telegram",
        telegram: { token, chatId },
      },
      context
    );
  const call = (name: string, input: JsonObject, actor = "alice") => {
    const tool = surface.surface.tools.find((tool) => tool.name === name)!;
    return tool.execute(tool.inputSchema.parse({ view: "tg", ...input }), {
      ...toolContext,
      actor,
    });
  };
  return {
    surface,
    pages,
    updates,
    requests,
    renders,
    navigate,
    closeView,
    fetch,
    context,
    open,
    call,
    abort,
  };
}
afterEach(() => vi.useRealTimers());
describe("Telegram surface", () => {
  it("drains old updates, polls with an offset, keeps edits in one message and masks tokens", async () => {
    const f = fixture();
    f.updates.push([{ update_id: 1, message: message(1, "old") }], []);
    await f.open();
    await f.call("telegram_send", { text: "@sample_bot hello", reply_to: 3 });
    expect(f.requests.find((item) => item.method === "sendMessage")?.body).toEqual({
      chat_id: -10,
      text: "@sample_bot hello",
      reply_parameters: { message_id: 3 },
    });
    f.updates.push(
      [
        {
          update_id: 2,
          message: { ...message(20, "Thinking"), reply_to_message: { message_id: 10 } },
        },
      ],
      [
        {
          update_id: 3,
          edited_message: { ...message(20, `Done ${token}`), reply_to_message: { message_id: 10 } },
        },
      ]
    );
    await f.call("telegram_read", {});
    const result = await f.call("telegram_wait_for", {
      contains: "Done",
      reply_to: "mine",
      quiet: 0,
    });
    expect(result.data.messages).toEqual([expect.objectContaining({ id: 20, text: "Done ***" })]);
    expect(f.renders.at(-1)?.content).toMatchObject({
      template: "telegram",
      messages: [{ id: "10" }, { id: "20" }],
    });
    expect(JSON.stringify(f.renders)).not.toContain(token);
    expect(f.requests.filter((item) => item.method === "getUpdates").at(-1)?.body.offset).toBe(3);
    expect(
      await f.surface.expect(
        {
          actor: "alice",
          view: "tg",
          condition: { type: "telegram.message", reply_to: "mine", contains: "Done", count: 1 },
        },
        f.context
      )
    ).toMatchObject({ passed: true, evidence: { count: 1 } });
  });
  it("resolves a private bot username to the numeric chat ID returned by Telegram", async () => {
    const f = fixture();
    await f.open("@sample_bot");
    expect(f.requests.map((r) => r.method)).toEqual(["getMe", "getChat", "getUpdates"]);
    expect(f.requests.find((r) => r.method === "getChat")?.body).toEqual({
      chat_id: "@sample_bot",
    });
    f.updates.push([{ update_id: 1, message: message(20, "Private reply") }]);
    expect(await f.call("telegram_read", {})).toMatchObject({
      data: {
        messages: expect.arrayContaining([expect.objectContaining({ text: "Private reply" })]),
      },
    });
    await f.call("telegram_send", { text: "/start" });
    await f.call("telegram_send", { text: "Follow up" });
    expect(
      f.requests.filter((item) => item.method === "sendMessage").map((item) => item.body.chat_id)
    ).toEqual([-10, -10]);
  });
  it("does not satisfy a new turn with an old answer, but accepts an already-read new answer", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.open();
    f.updates.push([{ update_id: 1, message: message(5, "Done") }]);
    await f.call("telegram_read", {});
    await f.call("telegram_send", { text: "Ask again" });
    const request = {
      actor: "alice",
      view: "tg",
      condition: { type: "telegram.message", contains: "Done" },
    };
    expect(await f.surface.expect(request, f.context)).toMatchObject({ passed: false });
    const done = vi.fn();
    const pending = f.call("telegram_wait_for", { contains: "Done", quiet: 0 }).then(done);
    await vi.advanceTimersByTimeAsync(250);
    expect(done).not.toHaveBeenCalled();
    f.updates.push([{ update_id: 2, message: message(20, "Done again") }]);
    await f.call("telegram_read", {});
    await vi.advanceTimersByTimeAsync(250);
    await pending;
    expect(await f.surface.expect(request, f.context)).toMatchObject({ passed: true });
  });
  it("shares an in-flight refresh between tools and expectations and paints a batch once", async () => {
    const f = fixture();
    await f.open();
    let release!: (response: Response) => void;
    f.fetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })
    );
    const read = f.call("telegram_read", {});
    const check = f.surface.expect(
      { actor: "alice", view: "tg", condition: { type: "telegram.message", contains: "Done" } },
      f.context
    );
    expect(f.requests.filter((r) => r.method === "getUpdates")).toHaveLength(1);
    release(
      Response.json({
        ok: true,
        result: [
          { update_id: 1, message: message(20, "Thinking") },
          { update_id: 2, edited_message: message(20, "Done") },
        ],
      })
    );
    await Promise.all([read, check]);
    expect(f.fetch).toHaveBeenCalledTimes(3);
    expect(f.renders).toHaveLength(2);
    expect(f.renders.at(-1)?.content).toMatchObject({ messages: [{ time: "00:00:01" }] });
  });
  it("retries a shared poll once with the live waiter's signal when its owner is cancelled", async () => {
    const f = fixture();
    await f.open();
    f.fetch.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), {
            once: true,
          });
        })
    );
    const read = f.call("telegram_read", {});
    const waiting = f.surface.expect(
      { actor: "alice", view: "tg", condition: { type: "telegram.message", contains: "Done" } },
      { ...f.context, signal: new AbortController().signal }
    );
    expect(f.fetch).toHaveBeenCalledTimes(3);
    f.updates.push([{ update_id: 1, message: message(20, "Done") }]);
    f.abort.abort();
    expect(await read).toMatchObject({ error: { code: "env", message: "env: Telegram timeout" } });
    expect(await waiting).toMatchObject({ passed: true });
    expect(f.fetch).toHaveBeenCalledTimes(4);
    expect(f.fetch.mock.calls[3]![1]!.signal!.aborted).toBe(false);
    expect(f.renders).toHaveLength(2);
  });
  it("does not retry shared API failures or a cancelled waiter's own request", async () => {
    const f = fixture();
    await f.open();
    let release!: (response: Response) => void;
    f.fetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })
    );
    const read = f.call("telegram_read", {});
    const abort = new AbortController();
    const waiting = f.surface.expect(
      { actor: "alice", view: "tg", condition: { type: "telegram.message", contains: "Done" } },
      { ...f.context, signal: abort.signal }
    );
    const rejected = expect(waiting).rejects.toThrow("Telegram unauthorized (401)");
    release(Response.json({ ok: false, error_code: 401, description: token }, { status: 401 }));
    expect(await read).toMatchObject({
      error: { code: "env", message: "env: Telegram unauthorized (401)" },
    });
    await rejected;
    expect(f.fetch).toHaveBeenCalledTimes(3);

    f.fetch.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), {
            once: true,
          });
        })
    );
    const cancelledRead = f.call("telegram_read", {});
    const cancelledWait = f.surface.expect(
      { actor: "alice", view: "tg", condition: { type: "telegram.message", contains: "Done" } },
      { ...f.context, signal: abort.signal }
    );
    const cancelled = expect(cancelledWait).rejects.toThrow();
    abort.abort();
    f.abort.abort();
    expect(await cancelledRead).toMatchObject({ error: { code: "env" } });
    await cancelled;
    expect(f.fetch).toHaveBeenCalledTimes(4);
  });
  it("keeps different chats sending while one chat is throttled", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.open();
    await f.surface.open(
      {
        actor: "bob",
        view: "other",
        type: "rendered",
        template: "telegram",
        telegram: { token: "another-fake-token", chatId: -20 },
      },
      f.context
    );
    for (let i = 0; i < 18; i++) await f.call("telegram_send", { text: "hello" });
    const done = vi.fn();
    const blocked = f.call("telegram_send", { text: "waiting" }).then(done);
    const tool = f.surface.surface.tools.find((t) => t.name === "telegram_send")!;
    const otherDone = vi.fn();
    const other = tool
      .execute(tool.inputSchema.parse({ view: "other", text: "independent" }), {
        actor: "bob",
        signal: f.context.signal,
        emit: f.context.emit,
      })
      .then(otherDone);
    await vi.advanceTimersByTimeAsync(1);
    expect(otherDone).toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    await Promise.all([blocked, other]);
  });
  it("closes and forgets a view if its initial paint fails, even when opening was cancelled", async () => {
    const f = fixture();
    f.renders.push = () => {
      f.abort.abort();
      throw new Error("paint failed");
    };
    await expect(f.open()).rejects.toThrow("paint failed");
    expect(f.surface.owns("tg")).toBe(false);
    expect(f.closeView).toHaveBeenCalledWith(
      { view: "tg" },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(f.closeView.mock.calls[0]![1].signal.aborted).toBe(false);
  });
  it("returns forbidden when a URL button fails target policy", async () => {
    const f = fixture();
    await f.open();
    f.updates.push([
      {
        update_id: 1,
        message: {
          ...message(20, "Card"),
          reply_markup: { inline_keyboard: [[{ text: "View", url: "https://outside.test" }]] },
        },
      },
    ]);
    f.navigate.mockRejectedValueOnce(
      new StageError(403, "url_forbidden", "URL is outside the allowed origins")
    );
    expect(await f.call("telegram_open_button", { text: "View", page: "page" })).toMatchObject({
      error: { code: "forbidden" },
    });
  });
  it("masks credentials before entity markup can split the secret across text nodes", async () => {
    const f = fixture();
    await f.open();
    f.updates.push([
      {
        update_id: 1,
        message: { ...message(20, token), entities: [{ type: "bold", offset: 0, length: 6 }] },
      },
    ]);
    await f.call("telegram_read", {});
    expect(f.renders.at(-1)?.content).toMatchObject({
      template: "telegram",
      messages: [{ html: "<p>***</p>" }],
    });
  });
  it("waits 30 seconds after the last edit by default and ignores the actor's sent message", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.open();
    await f.call("telegram_send", { text: "hello" });
    f.updates.push([{ update_id: 1, message: message(20, "Thinking") }]);
    const finished = vi.fn();
    const pending = f.call("telegram_wait_for", {}).then(finished);
    await vi.advanceTimersByTimeAsync(29000);
    expect(finished).not.toHaveBeenCalled();
    f.updates.push([{ update_id: 2, edited_message: message(20, "Done") }]);
    await vi.advanceTimersByTimeAsync(29000);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1250);
    await pending;
    expect(finished).toHaveBeenCalledWith(
      expect.objectContaining({ data: { messages: [expect.objectContaining({ text: "Done" })] } })
    );
  });
  it("enforces actor ownership, opens URL buttons, and classifies unsupported buttons", async () => {
    const f = fixture();
    await f.open();
    f.updates.push([
      {
        update_id: 1,
        message: {
          ...message(20, "Card"),
          reply_markup: {
            inline_keyboard: [
              [
                { text: "View", url: "https://example.test/workspace" },
                { text: "Stop", callback_data: "stop" },
                { text: "Bind", url: "https://t.me/bot?start=code" },
                { text: "Bind with port", url: "https://t.me:443/bot?start=code" },
                { text: "Bind with credentials", url: "https://fixture@telegram.me/bot" },
              ],
            ],
          },
        },
      },
    ]);
    await expect(f.call("telegram_read", {}, "bob")).rejects.toThrow("not available");
    expect(await f.call("telegram_open_button", { text: "View", page: "foreign" })).toMatchObject({
      error: { code: "forbidden" },
    });
    expect(await f.call("telegram_open_button", { text: "View", page: "page" })).toMatchObject({
      data: { url: "https://example.test/workspace" },
    });
    expect(f.navigate).toHaveBeenCalledWith(
      "page",
      "https://example.test/workspace",
      expect.objectContaining({ actor: "alice" })
    );
    for (const text of ["Stop", "Bind", "Bind with port", "Bind with credentials"])
      expect(await f.call("telegram_open_button", { text, page: "page" })).toMatchObject({
        error: { code: "bot_unsupported" },
      });
    expect(f.navigate).toHaveBeenCalledTimes(1);
  });
  it("reserves two restoration sends and throttles the 19th tool send", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.open();
    for (let i = 0; i < 18; i++) await f.call("telegram_send", { text: "hello" });
    const done = vi.fn();
    const pending = f.call("telegram_send", { text: "last" }).then(done);
    await vi.advanceTimersByTimeAsync(59999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(f.requests.filter((item) => item.method === "sendMessage")).toHaveLength(19);
  });
  it("does not send after cancellation", async () => {
    const f = fixture();
    await f.open();
    f.abort.abort();
    expect(await f.call("telegram_send", { text: "cancelled" })).toMatchObject({
      error: { code: "env" },
    });
    expect(f.requests.filter((item) => item.method === "sendMessage")).toHaveLength(0);
  });
  it("rejects concurrent use of the same bot before issuing another API request", async () => {
    const f = fixture();
    const pending = f.open();
    await expect(
      f.surface.open(
        {
          actor: "bob",
          view: "other",
          type: "rendered",
          template: "telegram",
          telegram: { token, chatId: -20 },
        },
        f.context
      )
    ).rejects.toThrow("only one active view");
    await pending;
    expect(f.requests.filter((item) => item.method === "getMe")).toHaveLength(1);
  });
  it("checks no_message over the entire requested interval and fails immediately on a match", async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.open();
    const request = {
      actor: "alice",
      view: "tg",
      condition: { type: "telegram.no_message", contains: "duplicate", for: "1s" },
    };
    const done = vi.fn();
    const pending = f.surface.expect(request, f.context).then(done);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ passed: true }));
    f.updates.push([{ update_id: 1, message: message(20, "duplicate") }]);
    expect(await f.surface.expect(request, f.context)).toMatchObject({
      passed: false,
      evidence: { terminal: true },
    });
    // Previously observed history is outside the next observation interval.
    const next = f.surface.expect(request, f.context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await next).toMatchObject({ passed: true });
    f.updates.push([{ update_id: 2, edited_message: message(20, "duplicate edited") }]);
    expect(await f.surface.expect(request, f.context)).toMatchObject({
      passed: false,
      evidence: { terminal: true },
    });
  });
});
it("renders entities, rich blocks, unknown content and hostile text without executing it", () => {
  expect(
    messageHtml({
      ...message(1, "Hello <script>"),
      entities: [{ type: "bold", offset: 0, length: 5 }],
    })
  ).toBe("<p><b>Hello</b> &lt;script&gt;</p>");
  const rich: TelegramMessage = {
    ...message(1, ""),
    rich_message: {
      blocks: [
        { type: "table", cells: [[{ text: "Answer", is_header: true }]] },
        {
          type: "blockquote",
          blocks: [{ type: "paragraph", text: [{ type: "bold", text: "Ready" }] }],
        },
        { type: "future_block" },
        { type: "list", items: null },
      ],
    },
  };
  expect(messageHtml(rich)).toContain("<th>Answer</th>");
  expect(messageHtml(rich)).toContain("<b>Ready</b>");
  expect(messageHtml(rich)).toContain("<aside>unrendered: block future_block</aside>");
  expect(messagePlain(rich)).toContain("Answer\nReady");
});

it("replays Telegram sends and waits through permissions, secrets and the bound chat", async () => {
  const f = fixture();
  await f.open();
  vi.mocked(f.pages.observe).mockResolvedValue({
    shot: "fixture.png",
    thumbnail: new Uint8Array([0]),
    fingerprint: "same",
  });
  const gateway = new ToolGateway({
    clock: new FakeClock(),
    surfaces: [f.surface.surface],
    secrets: { password: "fake-chat-password" },
    permissions: { alice: ["telegram_send", "telegram_wait_for"] },
  });
  gateway.setStep({ actor: "alice", step: "send", level: "hybrid" });
  const log = new FakeStage();
  f.updates.push([{ update_id: 1, message: message(21, "Ready") }]);
  const request: ReplayRequest = {
    actor: "alice",
    step: "send",
    commands: [
      { tool: "telegram_send" as const, args: { view: "tg", text: "{{secrets.password}}" } },
      { tool: "telegram_wait_for" as const, args: { view: "tg", contains: "Ready", quiet: 0 } },
    ],
    postconditions: [{ type: "telegram.message", view: "tg", contains: "Ready", count: 1 }],
  };
  expect(
    await gateway.replay(
      request,
      { ...f.context, emit: log.append.bind(log) },
      f.surface.expect.bind(f.surface)
    )
  ).toEqual({ ok: true });
  expect(f.requests.find((item) => item.method === "sendMessage")?.body).toMatchObject({
    chat_id: -10,
    text: "fake-chat-password",
  });
  gateway.setStep({ actor: "bob", step: "send", level: "hybrid" });
  const missingPermission = { ...request, actor: "bob" };
  expect(
    await gateway.replay(
      missingPermission,
      { ...f.context, emit: log.append.bind(log) },
      f.surface.expect.bind(f.surface)
    )
  ).toMatchObject({ ok: false, commandIndex: 0 });
});
