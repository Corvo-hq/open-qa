import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GmailInbox } from "./vendor/gmail";
import type { ExpectRequest } from "@corvo/qa-engine/protocol";
import type { EventInput } from "./event-log";
import { emailSurface } from "./email-surface";
import { ExpectEngine } from "./expect-engine";
import { PageViews, type PageView } from "./page-views";
import { pageConfigSchema } from "./page-policy";

// Route the engine's Node promise timer through the fakeable global timer.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number, value: unknown, { signal }: { signal: AbortSignal }) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const aborted = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", aborted);
        resolve(value);
      }, ms);
      signal.addEventListener("abort", aborted, { once: true });
    }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-26T00:00:00Z"));
  // Node's native AbortSignal.timeout uses an internal clock outside fake timers.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const recipient = "member+run@example.test";
const request: ExpectRequest = {
  actor: "member",
  view: "mail",
  condition: { type: "email.received", to: recipient.toUpperCase(), within: "5s" },
};
function fixture(
  list: (attempt: number, signal?: AbortSignal | null) => Promise<Response>,
  age = 0
) {
  const events: EventInput[] = [];
  const emit = (event: EventInput) => {
    events.push(event);
    return { ...event, seq: events.length, t: Date.now() };
  };
  const info = {
    actor: "member",
    view: "mail",
    type: "rendered" as const,
    url: "http://example.test/rendered",
  };
  const pages = new PageViews(
    pageConfigSchema.parse({ target: "dev", allowedOrigins: ["http://example.test"] }),
    ".",
    ["member"]
  );
  // Only the bound view identity is used; rendering is stubbed, so no browser starts.
  const entry = { info, template: "email", email: { address: recipient }, emit } as PageView;
  vi.spyOn(pages, "entry").mockReturnValue(entry);
  vi.spyOn(pages, "list").mockReturnValue([info]);
  const render = vi.spyOn(pages, "render").mockResolvedValue({ view: "mail", rendered: true });
  let attempts = 0;
  const dates: number[] = [];
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.includes("oauth2")) return Response.json({ access_token: "fake-access" });
    if (url.includes("/messages?")) {
      dates.push(Date.now());
      return list(++attempts, init?.signal);
    }
    return Response.json({
      internalDate: String(Date.now() - age),
      payload: {
        headers: [
          { name: "To", value: recipient },
          { name: "Subject", value: "Invitation" },
        ],
        mimeType: "text/plain",
        body: { data: Buffer.from("Join the workspace").toString("base64url") },
      },
    });
  });
  const inbox = new GmailInbox(
    { clientId: "fake-id", clientSecret: "fake-secret", refreshToken: "fake-refresh" },
    transport
  );
  const surface = emailSurface(pages, inbox, [], vi.fn());
  const engine = new ExpectEngine({ surfaces: [surface], clock: { now: () => Date.now() } });
  const context = { signal: new AbortController().signal, emit };
  return { engine, context, dates, events, render, surface, transport };
}
const mail = () => Response.json({ messages: [{ id: "m" }] });
const empty = () => Response.json({ messages: [] });

it("polls until a message arrives and emits a single success", async () => {
  const f = fixture(async (attempt) => (attempt >= 3 ? mail() : empty()));
  const start = Date.now();
  const pending = f.engine.expect(request, f.context);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await pending).toMatchObject({ passed: true, evidence: { ids: ["m"] } });
  expect(f.dates.map((date) => date - start)).toEqual([0, 1000, 2000]);
  expect(f.events).toHaveLength(1);
  expect(f.render).toHaveBeenCalledTimes(1);
});

it.each([429, 503])("recovers from %i within the expectation budget", async (status) => {
  const f = fixture(async (attempt) =>
    attempt === 1 ? new Response("private", { status, headers: { "retry-after": "2" } }) : mail()
  );
  const start = Date.now();
  const pending = f.engine.expect(request, f.context);
  await vi.advanceTimersByTimeAsync(2000);
  expect((await pending).passed).toBe(true);
  expect(f.dates.map((date) => date - start)).toEqual([0, status === 429 ? 2000 : 1000]);
  expect(f.events).toHaveLength(1);
});

it.each([
  [429, "email_rate"],
  [503, "email_unavailable"],
] as const)("keeps persistent %i as an infrastructure failure", async (status, code) => {
  const f = fixture(async () => new Response("private", { status }));
  const pending = expect(
    f.engine.expect(
      { ...request, condition: { ...request.condition, within: "2500ms" } },
      f.context
    )
  ).rejects.toMatchObject({ code });
  await vi.advanceTimersByTimeAsync(2500);
  await pending;
  expect(f.events).toEqual([]);
});

it("aborts a hung provider read at expectDeadline without fabricating absence", async () => {
  let readSignal: AbortSignal | null | undefined;
  const f = fixture(async (_attempt, signal) => {
    readSignal = signal;
    return new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
  });
  const pending = expect(
    f.engine.expect(
      { ...request, condition: { ...request.condition, within: "2500ms" } },
      f.context
    )
  ).rejects.toMatchObject({ code: "email_unavailable", message: "Email request timed out" });
  await vi.advanceTimersByTimeAsync(2499);
  expect(readSignal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(readSignal?.aborted).toBe(true);
  expect(f.context.signal.aborted).toBe(false);
  expect(f.events).toEqual([]);
});

it.each([
  [30000, true],
  [60001, false],
] as const)("allows bounded server clock skew of %i ms", async (age, passed) => {
  const f = fixture(async () => mail(), age);
  expect(
    await f.engine.expect(
      { ...request, condition: { type: "email.received", to: recipient } },
      f.context
    )
  ).toMatchObject({ passed });
  const listUrl = f.transport.mock.calls.find(([input]) =>
    String(input).includes("/messages?")
  )![0];
  expect(new URL(String(listUrl)).searchParams.get("q")).toContain(
    `after:${Math.floor((Date.now() - 60000) / 1000)}`
  );
});

it("refreshes the read cache at exactly one second", async () => {
  const f = fixture(async (attempt) => (attempt === 1 ? empty() : mail()));
  const read = () =>
    f.surface.tools
      .find((tool) => tool.name === "email_read")!
      .execute({ view: "mail" }, { actor: "member", signal: f.context.signal });
  expect((await read()).data.messages).toEqual([]);
  await vi.advanceTimersByTimeAsync(999);
  expect((await read()).data.messages).toEqual([]);
  expect(f.dates).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await read()).data.messages).toHaveLength(1);
  expect(f.dates).toHaveLength(2);
});
