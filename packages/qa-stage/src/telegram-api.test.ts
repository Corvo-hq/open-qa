import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { TelegramApi } from "./telegram-api";

const recorded = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/telegram/${name}.json`, import.meta.url), "utf8"));
const message = { message_id: 1, date: 1, chat: { id: -10, type: "supergroup" }, text: "hello" };
describe("Telegram Bot API", () => {
  it("honors retry_after and records only safe retry metadata", async () => {
    const sleep = vi.fn(async () => {});
    const retry = vi.fn();
    const seconds = recorded("rate-limit").floodWaits[0].retryAfter;
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ ok: false, error_code: 429, parameters: { retry_after: seconds } })
      )
      .mockResolvedValueOnce(Response.json({ ok: true, result: message }));
    const api = new TelegramApi("fake-private-token", { fetch: request, sleep, retry });
    expect(await api.send(-10, "hello")).toEqual(message);
    expect(sleep).toHaveBeenCalledWith(seconds * 1000, expect.any(AbortSignal));
    expect(retry).toHaveBeenCalledWith("sendMessage", seconds);
  });
  it("classifies malformed upstream payloads without exposing their values", async () => {
    const api = new TelegramApi("fake-private-token", {
      fetch: vi.fn(async () => Response.json({ ok: true, result: { id: "fake-private-token" } })),
    });
    await expect(api.me()).rejects.toThrow(/^env: Telegram bad_response$/);
  });
  it("never includes token or upstream error text in errors", async () => {
    const api = new TelegramApi("fake-private-token", {
      fetch: vi.fn().mockRejectedValue(new Error("https://api.telegram.org/botfake-private-token")),
    });
    await expect(api.send(-10, "hello")).rejects.toThrow("env: Telegram request_failed");
  });
});

it.each([
  [401, "unauthorized"],
  [409, "conflict_webhook_or_poller"],
  [400, "chat_not_found"],
])("classifies %s without forwarding the description", async (code, reason) => {
  const api = new TelegramApi("fake-private-token", {
    fetch: vi.fn(async () =>
      Response.json(
        {
          ok: false,
          error_code: code,
          description: "Bad Request: chat not found fake-private-token",
        },
        { status: Number(code) }
      )
    ),
  });
  await expect(api.chat("@sample_bot")).rejects.toMatchObject({
    code,
    reason,
    message: `env: Telegram ${reason} (${code})`,
  });
});
it("reports transport cancellation as a fixed timeout reason", async () => {
  const controller = new AbortController();
  controller.abort();
  const request = vi.fn();
  await expect(
    new TelegramApi("fake-private-token", { fetch: request }).me(controller.signal)
  ).rejects.toMatchObject({ reason: "timeout" });
  expect(request).not.toHaveBeenCalled();
});
it("decodes recorded cards, rich messages, replies and edits through the API boundary", async () => {
  const entries = recorded("reply-edits") as {
    kind: string;
    message: { message_id: number; reply_to_message?: { message_id: number } };
  }[];
  const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({
      ok: true,
      result: entries.map((entry, i) => ({
        update_id: i + 1,
        [entry.kind === "edited" ? "edited_message" : "message"]: entry.message,
      })),
    })
  );
  const api = new TelegramApi("fake-private-token", { fetch: request });
  const updates = await api.updates();
  expect(updates[0]!.message?.reply_to_message).toEqual({
    message_id: entries[0]!.message.reply_to_message!.message_id,
  });
  expect(updates[1]!.message?.message_id).toEqual(updates[2]!.edited_message?.message_id);
  expect(updates[2]!.edited_message?.edit_date).toBe(2);
  await api.updates();
  expect(JSON.parse(String(request.mock.calls[1]![1]?.body)).offset).toBe(4);
  for (const name of ["alert-intro", "alert-finalize", "chat-reply"]) {
    const raw = recorded(name);
    const sent = await new TelegramApi("fake-private-token", {
      fetch: vi.fn(async () => Response.json({ ok: true, result: raw })),
    }).send(-10, "fixture");
    expect(sent.message_id).toBe(raw.message_id);
    expect(sent.rich_message ?? sent.entities).toEqual(raw.rich_message ?? raw.entities);
  }
});
