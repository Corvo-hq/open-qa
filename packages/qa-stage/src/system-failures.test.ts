import { afterEach, expect, it, vi } from "vitest";
import type { ExpectRequest } from "@corvo/qa-engine/protocol";
import { ExpectEngine } from "./expect-engine";
import { httpSurface } from "./system-http";
import { logsSurface } from "./system-logs";
import { githubSurface } from "./system-github";
import { pageConfigSchema } from "./page-policy";

// Keep the production polling loop, but advance its node timer with virtual time.
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
}));

const policy = pageConfigSchema.parse({ target: "staging", allowedOrigins: ["https://fake.test"] });
const context = () => ({ signal: new AbortController().signal, emit: vi.fn() });
afterEach(() => vi.useRealTimers());

it.each([
  { url: "https://fake.test", reason: "Response is not valid JSON", calls: 1 },
  { url: "https://outside.test", reason: "HTTP URL is outside the allowed origins", calls: 0 },
])("returns a failed HTTP JSON expectation: $reason", async ({ url, reason, calls }) => {
  const fetcher = vi.fn(async () => new Response("not JSON"));
  const engine = new ExpectEngine({
    surfaces: [httpSurface(policy, fetcher)],
    clock: { now: Date.now },
  });
  expect(
    await engine.expect(
      { actor: "alice", condition: { type: "http.json", url, equals: {} } },
      context()
    )
  ).toMatchObject({ passed: false, reason });
  expect(fetcher).toHaveBeenCalledTimes(calls);
});

it.each([
  {
    response: () => new Response("private backend details", { status: 429 }),
    reason: "System backend rate limit exceeded (HTTP 429)",
  },
  {
    response: () => new Response("x".repeat(1024 * 1024 + 1)),
    reason: "System result exceeds 1 MiB",
  },
])(
  "reports $reason once without leaking backend data or retrying",
  async ({ response, reason }) => {
    const fetcher = vi.fn(async () => response());
    const engine = new ExpectEngine({
      surfaces: [logsSurface({ project: "qa-testapp", accessToken: "fake-token" }, fetcher)],
      clock: { now: Date.now },
    });
    const driver = context();
    expect(
      await engine.expect(
        {
          actor: "alice",
          condition: { type: "logs.entry", filter: "severity=ERROR", within: "1m" },
        },
        driver
      )
    ).toMatchObject({ passed: false, reason });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(JSON.stringify(driver.emit.mock.calls)).not.toContain("private backend details");
  }
);

it.each(["logs", "github", "http"])(
  "polls %s no faster than once every five seconds",
  async (name) => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => {
      const ready = fetcher.mock.calls.length >= 3;
      return Response.json(
        name === "logs"
          ? { entries: ready ? [{}] : [] }
          : name === "github"
            ? ready
              ? [{ title: "ready", state: "open", merged_at: null }]
              : []
            : { ready }
      );
    });
    const surface =
      name === "logs"
        ? logsSurface({ project: "qa-testapp", accessToken: "fake-token" }, fetcher)
        : name === "github"
          ? githubSurface({ repos: ["test/repo"], token: "fake-token" }, fetcher)
          : httpSurface(policy, fetcher);
    const condition: ExpectRequest["condition"] =
      name === "logs"
        ? { type: "logs.entry", filter: "severity=ERROR", within: "15s" }
        : name === "github"
          ? { type: "github.pr", repo: "test/repo", within: "15s" }
          : { type: "http.json", url: "https://fake.test", equals: { ready: true }, within: "15s" };
    const engine = new ExpectEngine({ surfaces: [surface], clock: { now: Date.now } });
    const driver = context();
    const pending = engine.expect({ actor: "alice", condition }, driver);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ passed: true });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(driver.emit).toHaveBeenCalledOnce();
  }
);
