import { expect, it } from "vitest";
import { compile } from "./compile";
import { parseFlow, type FlowInput } from "./flow";
import { Together, TogetherTimeoutError } from "./together";

const flow: FlowInput = {
  key: "together",
  name: "Together",
  story: "Two users submit together",
  actors: { alice: {}, bob: {} },
  views: { web: { surface: "testapp" } },
  steps: [
    { id: "ready", actor: "alice", do: "Open the page" },
    {
      id: "send",
      together: ["alice", "bob"],
      after: "ready",
      do: { alice: "Send A", bob: "Send B" },
    },
    { id: "read", actor: "alice", do: "Read the reply" },
    { id: "other", actor: "bob", after: "send", do: "Read the reply" },
  ],
};
it("preserves the participant deadline for every fire waiter when the transport loses its reason", async () => {
  const plan = compile(
    parseFlow({ ...flow, steps: [{ id: "send", together: ["alice", "bob"], do: "Send" }] })
  );
  const together = new Together(plan.barriers, async (_barrier, signal) => {
    return new Promise((_, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new DOMException("Request aborted", "AbortError")),
        { once: true }
      );
    });
  });
  const deadline = new AbortController();
  const waits = plan.lanes.map((lane) => {
    const step = lane.steps[0]!;
    together.follow({
      kind: "armed",
      by: "agent",
      actor: step.actor,
      step: step.id,
      barrier: "send",
      tool: "web_click",
      seq: 1,
      t: 0,
    });
    return together.wait(
      step,
      step.actor === "alice" ? deadline.signal : new AbortController().signal
    );
  });
  expect(together.isFiring("send")).toBe(true);
  const reason = new TogetherTimeoutError(
    "Together send exceeded 1000ms during fire (step send/alice); actions may already have executed"
  );
  deadline.abort(reason);
  expect(await Promise.allSettled(waits)).toEqual([
    { status: "rejected", reason },
    { status: "rejected", reason },
  ]);
  expect(together.isFiring("send")).toBe(false);
});
it("stops reporting fire in progress after completion and never releases the batch again", async () => {
  const plan = compile(
    parseFlow({ ...flow, steps: [{ id: "send", together: ["alice", "bob"], do: "Send" }] })
  );
  let calls = 0;
  const together = new Together(plan.barriers, async () => {
    calls++;
    return { barrier: "send", actions: [], maxSkewMs: 0 };
  });
  const waits = plan.lanes.map((lane) => {
    const step = lane.steps[0]!;
    together.follow({
      kind: "armed",
      by: "agent",
      actor: step.actor,
      step: step.id,
      barrier: "send",
      tool: "web_click",
      seq: 1,
      t: 0,
    });
    return together.wait(step, new AbortController().signal);
  });
  expect(together.isFiring("send")).toBe(true);
  await Promise.all(waits);
  expect(together.isFiring("send")).toBe(false);
  await together.wait(plan.lanes[0]!.steps[0]!, new AbortController().signal);
  expect(calls).toBe(1);
});
it("expands together into actor arm steps and a dependency barrier", () => {
  const plan = compile(parseFlow(flow));
  expect(plan.barriers).toEqual([
    { id: "send", actors: ["alice", "bob"], after: ["send/alice", "send/bob"] },
  ]);
  expect(plan.lanes[0].steps[1]).toMatchObject({
    id: "send/alice",
    barrier: "send",
    actor: "alice",
    do: "Send A",
    after: ["ready"],
  });
  expect(plan.lanes[1].steps[0]).toMatchObject({
    id: "send/bob",
    barrier: "send",
    actor: "bob",
    do: "Send B",
    after: ["ready"],
  });
  expect(plan.lanes[0].steps[2].after).toEqual(["send"]);
  expect(plan.lanes[1].steps[1].after).toEqual(["send"]);
});
it.each([
  { together: ["alice", "bob"], do: { alice: "Send" } },
  { together: ["alice", "bob"], actor: "alice", do: "Send" },
  { together: ["alice", "bob"], expect: [{ "web.visible": { text: "Hi" } }] },
])("rejects ambiguous or incomplete together instructions", (step) => {
  expect(() => compile(parseFlow({ ...flow, steps: [step] }))).toThrow(/together/);
});
it("rejects cycles through a together barrier", () => {
  expect(() =>
    compile(
      parseFlow({
        ...flow,
        steps: [
          { id: "send", together: ["alice", "bob"], after: "read", do: "Send" },
          { id: "read", actor: "alice", do: "Read" },
        ],
      })
    )
  ).toThrow(/cycle|later/);
});
it("rejects a generated actor step ID that collides with another step", () => {
  expect(() =>
    compile(
      parseFlow({
        ...flow,
        steps: [
          { id: "send", together: ["alice", "bob"], do: "Send" },
          { id: "send/alice", actor: "bob", do: "Read" },
        ],
      })
    )
  ).toThrow(/conflicts/);
});
