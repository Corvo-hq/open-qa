import { afterEach, expect, it, vi } from "vitest";
import { draftCommand } from "./draft-command";
import { draftIssue } from "./draft-api";
vi.mock("@corvo/qa-agents", () => ({ PiRuntime: class {} }));
vi.mock("./draft-api", () => ({ draftIssue: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
it("prints cumulative usage even when generation fails and forwards the configured timeout", async () => {
  vi.stubEnv("OPENAI_API_KEY", "fake-team-key");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(draftIssue).mockImplementationOnce(async (request, deps) => {
    expect(request.timeoutMs).toBe(900_000);
    deps.onUsage?.({ inputTokens: 10, outputTokens: 2, costUsd: 0.1, costUnknown: true });
    throw new Error("Draft validation failed");
  });
  await expect(
    draftCommand({ issue: "42", model: "fixture", screenshots: false, timeout: "900000" })
  ).rejects.toThrow(/validation failed/);
  expect(log).toHaveBeenCalledWith(
    'Draft usage: {"inputTokens":10,"outputTokens":2,"costUsd":0.1,"costUnknown":true}'
  );
});
it("does not print usage on a preflight failure and supplies the default timeout", async () => {
  vi.stubEnv("OPENAI_API_KEY", "fake-team-key");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(draftIssue).mockImplementationOnce(async (request) => {
    expect(request.timeoutMs).toBe(600_000);
    throw new Error("Cannot start fixture");
  });
  await expect(draftCommand({ issue: "42", model: "fixture", screenshots: false })).rejects.toThrow(
    /fixture/
  );
  expect(log).not.toHaveBeenCalled();
});
it.each(["SIGINT", "SIGTERM"] as const)(
  "forwards %s cancellation and awaits cleanup before removing listeners",
  async (signal) => {
    vi.stubEnv("OPENAI_API_KEY", "fake-team-key");
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    let cleaned = false;
    vi.mocked(draftIssue).mockImplementationOnce(async (request) => {
      expect(request.signal).toBeInstanceOf(AbortSignal);
      process.emit(signal);
      expect(request.signal?.aborted).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(process.listenerCount(signal)).toBe(before[signal === "SIGINT" ? 0 : 1]! + 1);
      cleaned = true;
      request.signal!.throwIfAborted();
      throw new Error("unreachable");
    });
    await expect(
      draftCommand({ issue: "42", model: "fixture", screenshots: false })
    ).rejects.toThrow(new RegExp(signal));
    expect(cleaned).toBe(true);
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  }
);
