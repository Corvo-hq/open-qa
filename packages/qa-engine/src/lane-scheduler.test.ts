import { describe, expect, it } from "vitest";
import { DeadlockError, LaneScheduler } from "./lane-scheduler";

const owners = new Map([
  ["code", "alice"],
  ["bind", "alice"],
  ["refused", "bob"],
]);
const step = (id: string, after: string[] = [], waitFor?: string) => ({ id, after, waitFor });
const never = new AbortController().signal;

describe("LaneScheduler", () => {
  it("releases a step once its after steps pass and its signal is sent", async () => {
    const lanes = new LaneScheduler(["alice", "bob"], owners);
    let released = false;
    const waiting = lanes
      .wait("bob", step("refused", ["bind"], "alice.bound"), never)
      .then(() => (released = true));
    lanes.stepPassed("bind");
    await Promise.resolve();
    expect(released).toBe(false);
    lanes.signalSent("alice.bound");
    await waiting;
    expect(released).toBe(true);
  });

  it("does not wait for steps that already passed or signals already sent", async () => {
    const lanes = new LaneScheduler(["alice"], owners);
    lanes.stepPassed("code");
    lanes.signalSent("alice.ready");
    await expect(lanes.wait("alice", step("bind", ["code"], "alice.ready"), never)).resolves.toBe(
      undefined
    );
  });

  it("is not a deadlock while another lane can still act", async () => {
    const lanes = new LaneScheduler(["alice", "bob"], owners);
    const waiting = lanes.wait("bob", step("refused", ["bind"]), never);
    lanes.stepPassed("code");
    lanes.stepPassed("bind");
    await expect(waiting).resolves.toBe(undefined);
  });

  it("rejects every wait with the wait graph when all lanes wait for each other", async () => {
    const lanes = new LaneScheduler(["alice", "bob"], owners);
    const alice = lanes.wait("alice", step("bind", [], "bob.ready"), never);
    const bob = lanes.wait("bob", step("refused", ["bind"], "alice.ready"), never);
    const error = await alice.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeadlockError);
    expect(await bob.catch((caught: unknown) => caught)).toBe(error);
    expect((error as DeadlockError).lanes).toEqual([
      { actor: "alice", step: "bind", waitsFor: ["signal bob.ready"] },
      { actor: "bob", step: "refused", waitsFor: ["step bind (alice)", "signal alice.ready"] },
    ]);
    expect((error as Error).message).toBe(
      "Deadlock: alice at step bind waits for signal bob.ready; bob at step refused waits for step bind (alice), signal alice.ready"
    );
    await expect(lanes.wait("alice", step("other"), never)).rejects.toBe(error);
  });

  it("counts a finished lane as unable to help", async () => {
    const lanes = new LaneScheduler(["alice", "bob"], owners);
    lanes.laneFinished("alice");
    await expect(lanes.wait("bob", step("refused", [], "alice.bound"), never)).rejects.toThrow(
      "Deadlock: alice has finished; bob at step refused waits for signal alice.bound"
    );
  });

  it("stops waiting when the signal aborts, without declaring a deadlock", async () => {
    const lanes = new LaneScheduler(["alice", "bob"], owners);
    const controller = new AbortController();
    const bob = lanes.wait("bob", step("refused", ["bind"]), controller.signal);
    controller.abort(new Error("stopped"));
    await expect(bob).rejects.toThrow("stopped");
    lanes.laneFinished("alice");
    await expect(lanes.wait("bob", step("refused"), never)).resolves.toBe(undefined);
  });
});
