import { expect, it, vi } from "vitest";
import { DiscordApi } from "./discord-api";

const message = {
  id: "123",
  channel_id: "456",
  author: { id: "789", username: "Sample app", bot: true },
  timestamp: "2026-10-25T12:00:00Z",
  content: "qa-marker recovered",
  embeds: [{ title: "Recovered", fields: [{ name: "Status", value: "Resolved" }] }],
  components: [
    {
      type: 1,
      components: [{ type: 2, style: 5, label: "Open report", url: "https://example.test/report" }],
    },
  ],
};
it("reads only the fixed Discord REST endpoint with a bot header and normalizes cards", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json([message]));
  const api = new DiscordApi("fake-observer-token", fetcher);
  expect(await api.read("456")).toMatchObject([
    {
      id: "123",
      author: "Sample app",
      buttons: [{ label: "Open report", url: "https://example.test/report", link: true }],
    },
  ]);
  expect(fetcher.mock.calls[0]?.[0]).toBe(
    "https://discord.com/api/v10/channels/456/messages?limit=100"
  );
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
    method: "GET",
    redirect: "error",
    headers: { authorization: "Bot fake-observer-token" },
  });
});
it("rejects malformed channels before transport and hides upstream response text", async () => {
  const fetcher = vi.fn<typeof fetch>(
    async () => new Response("fake-observer-token", { status: 403 })
  );
  const api = new DiscordApi("fake-observer-token", fetcher);
  await expect(api.read("../users/@me")).rejects.toThrow("Invalid Discord channel");
  expect(fetcher).not.toHaveBeenCalled();
  await expect(api.read("456")).rejects.toThrow("Discord observer cannot read this channel");
});
it("keeps interaction buttons visible but never classifies them as links", async () => {
  const api = new DiscordApi("fake-observer-token", async () =>
    Response.json([
      {
        ...message,
        components: [
          { type: 1, components: [{ type: 2, style: 1, label: "Stop", custom_id: "stop" }] },
        ],
      },
    ])
  );
  expect((await api.read("456"))[0]?.buttons).toEqual([{ label: "Stop", link: false }]);
});
it("rejects malformed and oversized API data with fixed errors", async () => {
  for (const response of [
    Response.json([{ ...message, id: 123 }]),
    new Response("x".repeat(2_000_001)),
  ]) {
    const api = new DiscordApi("fake-observer-token", async () => response);
    await expect(api.read("456")).rejects.toThrow(
      /Invalid Discord response|Discord response is too large/
    );
  }
});
it("honors cancellation and rate-limit backoff without leaking response bodies", async () => {
  const fetcher = vi.fn<typeof fetch>(
    async () =>
      new Response('{"retry_after":10,"token":"fake-observer-token"}', {
        status: 429,
        headers: { "retry-after": "10" },
      })
  );
  const api = new DiscordApi("fake-observer-token", fetcher);
  await expect(api.read("456")).rejects.toThrow("Discord observer is rate limited");
  await expect(api.read("456", AbortSignal.timeout(10))).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledTimes(1);
});
