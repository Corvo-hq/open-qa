import { afterEach, expect, it, vi } from "vitest";
import type { ExpectRequest, ExpectResult } from "@corvo/qa-engine/protocol";
import type { EventInput } from "./event-log";
import type { SurfaceAdapter } from "./surface-adapter";
import { ExpectEngine } from "./expect-engine";

afterEach(() => vi.useRealTimers());
const request: ExpectRequest = {
  actor: "alice",
  view: "web",
  step: "read",
  condition: { type: "web.visible", text: "Ready", within: "30s" },
};
function fixture(check: NonNullable<SurfaceAdapter["expect"]>) {
  const events: EventInput[] = [];
  const views: SurfaceAdapter["views"] = {
    list: () => [
      { actor: "alice", view: "web", type: "page" as const, url: "http://example.test" },
    ],
    observe: vi.fn(),
    snapshot: vi.fn(),
    screenshot: vi.fn(),
    text: vi.fn(),
  };
  const engine = new ExpectEngine({
    surfaces: [{ name: "web", tools: [], views, expect: check }],
    clock: { now: () => Date.now() },
  });
  const context = {
    emit: (event: EventInput) => {
      events.push(event);
      return { ...event, seq: events.length, t: 0 };
    },
    signal: new AbortController().signal,
  };
  return { engine, context, events };
}
it("returns at the first successful poll around 10s instead of waiting 30s and emits once", async () => {
  vi.useFakeTimers();
  const started = Date.now();
  const check = vi.fn(
    async (): Promise<ExpectResult> => ({
      passed: Date.now() - started >= 10000,
      evidence: { seen: "Ready" },
    })
  );
  const { engine, context, events } = fixture(check);
  const pending = engine.expect(request, context);
  await vi.advanceTimersByTimeAsync(10500);
  expect((await pending).passed).toBe(true);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    kind: "expect_result",
    actor: "alice",
    view: "web",
    step: "read",
    by: "conductor",
    result: { passed: true },
  });
  expect(check.mock.calls.length).toBeGreaterThan(1);
  expect(vi.getTimerCount()).toBe(0);
});
it("keeps the final failure reason and evidence at the deadline", async () => {
  vi.useFakeTimers();
  const { engine, context, events } = fixture(async () => ({
    passed: false,
    reason: "Image did not load",
    evidence: { images: [{ src: "/broken.png", error: "net::ERR_CONNECTION_CLOSED" }] },
  }));
  const pending = engine.expect(
    { ...request, condition: { type: "web.images_loaded", within: "250ms" } },
    context
  );
  await vi.advanceTimersByTimeAsync(250);
  expect(await pending).toMatchObject({
    passed: false,
    reason: "Image did not load",
    evidence: { images: [{ error: "net::ERR_CONNECTION_CLOSED" }] },
  });
  expect(events).toHaveLength(1);
});
it("checks once without within and returns fixed failures for unknown or invalid conditions", async () => {
  const check = vi.fn(async () => ({ passed: false, reason: "Missing", evidence: {} }));
  const { engine, context } = fixture(check);
  await engine.expect({ ...request, condition: { type: "web.visible", text: "Ready" } }, context);
  expect(check).toHaveBeenCalledTimes(1);
  expect(
    (await engine.expect({ ...request, condition: { type: "missing.check" } }, context)).passed
  ).toBe(false);
  expect(
    (
      await engine.expect(
        { ...request, condition: { type: "web.visible", within: "forever" } },
        context
      )
    ).passed
  ).toBe(false);
  expect(
    await engine.expect(
      { ...request, condition: { type: "web.visible", within: "999999999h" } },
      context
    )
  ).toMatchObject({ passed: false, reason: "Invalid expectation duration" });
  expect(check).toHaveBeenCalledTimes(1);
});
it("cancels pending polling without emitting a fabricated result", async () => {
  vi.useFakeTimers();
  const { engine, context, events } = fixture(async () => ({ passed: false, evidence: {} }));
  const controller = new AbortController();
  const pending = engine.expect(request, { ...context, signal: controller.signal });
  const rejected = expect(pending).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(100);
  controller.abort();
  await rejected;
  expect(events).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
it("rejects another actor's view before checking", async () => {
  const check = vi.fn(async () => ({ passed: true, evidence: {} }));
  const { engine, context } = fixture(check);
  await expect(engine.expect({ ...request, actor: "bob" }, context)).rejects.toThrow("View");
  expect(check).not.toHaveBeenCalled();
});

it("settles an in-flight check at its own bound without canceling the view at within", async () => {
  vi.useFakeTimers();
  const check = vi.fn(async (_request, { signal }) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(signal.aborted).toBe(false);
    return { passed: false, reason: "Missing", evidence: { visible: false } };
  });
  const { engine, context } = fixture(check);
  const pending = engine.expect(
    { ...request, condition: { type: "web.visible", text: "Ready", within: "100ms" } },
    context
  );
  await vi.advanceTimersByTimeAsync(150);
  expect(await pending).toMatchObject({ passed: false, reason: "Missing" });
  expect(check).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("never emits a raw adapter exception", async () => {
  const { engine, context, events } = fixture(async () => {
    throw new Error("Bearer private-token");
  });
  const result = await engine.expect(
    { ...request, condition: { type: "web.visible", text: "Ready" } },
    context
  );
  expect(result).toMatchObject({ passed: false, reason: "Expectation check failed", evidence: {} });
  expect(JSON.stringify(events)).not.toContain("private-token");
});
