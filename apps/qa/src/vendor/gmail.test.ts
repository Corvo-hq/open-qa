import { afterEach, expect, it, vi } from "vitest";
import { GmailInbox } from "./gmail";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const credentials = {
  clientId: "fake-id",
  clientSecret: "fake-secret",
  refreshToken: "fake-refresh",
};
it("filters exact recipients and dates, decodes nested MIME and caches checked messages", async () => {
  const transport = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.includes("oauth2"))
      return Response.json({ access_token: "fake-access", expires_in: 3600 });
    if (url.includes("/messages?"))
      return Response.json({ messages: [{ id: "old" }, { id: "other" }, { id: "current" }] });
    const id = url.split("/messages/")[1]!.split("?")[0];
    return Response.json({
      internalDate: id === "old" ? "999" : "1001",
      payload: {
        headers: [
          {
            name: "To",
            value: id === "other" ? "other@example.test" : "Member <member+run@example.test>",
          },
          { name: "From", value: "Example <sender@example.test>" },
          { name: "Subject", value: "Invitation" },
        ],
        mimeType: "multipart/alternative",
        parts: [
          { mimeType: "text/plain", body: { data: Buffer.from("Join now").toString("base64url") } },
          {
            mimeType: "text/html",
            body: {
              data: Buffer.from(
                '<a href="https://example.test/join?token=private">Accept invite</a>'
              ).toString("base64url"),
            },
          },
        ],
      },
    });
  });
  const inbox = new GmailInbox(credentials, transport);
  const options = { to: "MEMBER+run@Example.test", from: "SENDER@example.test", afterMs: 1000 };
  expect(await inbox.read(options)).toEqual([
    expect.objectContaining({
      subject: "Invitation",
      text: "Join now",
      html: expect.stringContaining("Accept invite"),
      date: 1001,
    }),
  ]);
  await inbox.read(options);
  expect(
    transport.mock.calls.filter(([url]) => String(url).includes("/messages/current?"))
  ).toHaveLength(1);
  expect(transport.mock.calls.filter(([url]) => String(url).includes("oauth2"))).toHaveLength(1);
});
it("returns safe failures, never the provider's words", async () => {
  for (const failure of [401, 429, 503, "invalid", "network"] as const) {
    const transport = vi.fn<typeof fetch>(async () => {
      if (failure === "network") throw new Error("private-provider-response");
      return failure === "invalid"
        ? Response.json({ access_token: 123 })
        : new Response("private-provider-response", { status: failure });
    });
    await expect(
      new GmailInbox(credentials, transport).read({ to: "member@example.test", afterMs: 0 }),
      String(failure)
    ).rejects.toThrow(/^Email (?:authorization failed|rate limited|unavailable|response invalid)$/);
  }
});
it("rejects invalid recipients before making requests", async () => {
  const transport = vi.fn();
  await expect(
    new GmailInbox(credentials, transport).read({
      to: "member@example.test OR to:other@example.test",
      afterMs: 0,
    })
  ).rejects.toThrow("Invalid inbox query");
  expect(transport).not.toHaveBeenCalled();
});
it("bounds provider payloads and MIME nesting before decoding", async () => {
  let payload: object = { mimeType: "text/plain", body: { data: "aA" } };
  for (let n = 0; n < 40; n++) payload = { parts: [payload] };
  const transport = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.includes("oauth2")) return Response.json({ access_token: "fake-access" });
    if (url.includes("/messages?")) return Response.json({ messages: [{ id: "m" }] });
    return Response.json({ internalDate: "1", payload });
  });
  await expect(
    new GmailInbox(credentials, transport).read({ to: "member@example.test", afterMs: 0 })
  ).rejects.toThrow("Email response invalid");
});
it("makes no request once the caller has cancelled", async () => {
  const transport = vi.fn<typeof fetch>();
  await expect(
    new GmailInbox(credentials, transport).read(
      { to: "member@example.test", afterMs: 0 },
      AbortSignal.abort()
    )
  ).rejects.toThrow();
  expect(transport).not.toHaveBeenCalled();
});

it("honors retry-after with a bounded cooldown", async () => {
  const rows: Array<[string, number]> = [
    ["2", 2000],
    ["120", 60000],
    ["0", 1000],
    ["invalid", 1000],
  ];
  for (const [retryAfter, cooldown] of rows) {
    vi.useFakeTimers();
    const transport = vi.fn<typeof fetch>(
      async () =>
        new Response("private", {
          status: 429,
          headers: { "retry-after": retryAfter },
        })
    );
    const inbox = new GmailInbox(credentials, transport);
    const query = { to: "member@example.test", afterMs: 0 };
    await expect(inbox.read(query)).rejects.toMatchObject({ reason: "rate" });
    await vi.advanceTimersByTimeAsync(cooldown - 1);
    await expect(inbox.read(query)).rejects.toMatchObject({ reason: "rate" });
    expect(transport, retryAfter).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(inbox.read(query)).rejects.toMatchObject({ reason: "rate" });
    expect(transport, retryAfter).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  }
});
