import { expect, it } from "vitest";
import { MAX_STEP_EVIDENCE_EVENTS, type RunEvent } from "./protocol";
import { StepEvidence } from "./step-evidence";

function request(seq: number, fields: Partial<Extract<RunEvent, { kind: "network" }>> = {}) {
  return {
    seq,
    t: seq,
    kind: "network",
    by: "system",
    actor: "visitor",
    step: "undo",
    view: "web",
    url: `https://example.test/poll?_=${seq}`,
    method: "GET",
    status: 200,
    ms: 1,
    ...fields,
  } satisfies RunEvent;
}

function consoleError(seq: number, text: string) {
  return {
    seq,
    t: seq,
    kind: "console",
    by: "system",
    actor: "visitor",
    step: "undo",
    view: "web",
    level: "error",
    text,
  } satisfies RunEvent;
}

function click(seq: number) {
  return {
    seq,
    t: seq,
    kind: "action",
    by: "agent",
    actor: "visitor",
    step: "undo",
    tool: "web_click",
    args: { ref: "undo" },
    ok: true,
    ms: 1,
  } satisfies RunEvent;
}

it("preserves successful writes surrounded by overflowing polling traffic", () => {
  const collector = new StepEvidence();
  for (let seq = 1; seq <= 150; seq++) collector.add(request(seq));
  const writes = ["POST", "PUT", "PATCH", "DELETE"].map((method, index) =>
    request(151 + index, { url: "https://example.test/items/42", method })
  );
  for (const event of writes) collector.add(event);
  for (let seq = 155; seq <= 304; seq++) collector.add(request(seq));

  const bundle = collector.snapshot();
  expect(bundle.incomplete).toBe(false);
  expect(bundle.events).toEqual(expect.arrayContaining(writes));
  expect(bundle.events).toHaveLength(MAX_STEP_EVIDENCE_EVENTS);
  expect(bundle.omittedEvents).toEqual({ network: 304 - MAX_STEP_EVIDENCE_EVENTS });
});

it("retains the first and last requests and drops only one observation at N+1", () => {
  const collector = new StepEvidence();
  const polls = MAX_STEP_EVIDENCE_EVENTS - 1;
  for (let seq = 1; seq <= polls; seq++) collector.add(request(seq));
  const repeated = { url: "https://example.test/summary" };
  collector.add(request(polls + 1, repeated));
  collector.add(request(polls + 2, repeated));
  const last = request(polls + 3);
  collector.add(last);

  const bundle = collector.snapshot();
  expect(bundle.incomplete).toBe(false);
  expect(bundle.events).toHaveLength(MAX_STEP_EVIDENCE_EVENTS);
  expect(bundle.events[0]).toEqual(request(1));
  expect(bundle.events.at(-2)).toMatchObject({
    seq: polls + 1,
    occurrences: 2,
    lastSeq: polls + 2,
  });
  expect(bundle.events.at(-1)).toEqual(last);
  expect(bundle.omittedEvents).toEqual({ network: 1 });
});

it.each(["console", "network"])(
  "reserves space for an action during a %s failure burst",
  (kind) => {
    const collector = new StepEvidence();
    const failures = MAX_STEP_EVIDENCE_EVENTS + 1;
    for (let seq = 1; seq <= failures; seq++) {
      collector.add(
        kind === "console" ? consoleError(seq, `Error ${seq}`) : request(seq, { status: 503 })
      );
    }
    const undo = click(failures + 1);
    collector.add(undo);

    const bundle = collector.snapshot();
    expect(bundle.events).toHaveLength(MAX_STEP_EVIDENCE_EVENTS);
    expect(bundle.events.at(-1)).toEqual(undo);
    expect(bundle.incomplete).toBe(true);
    expect(bundle.omittedEvents).toEqual({ [kind]: 2 });
  }
);

it("summarizes repeated console errors even when another observation separates them", () => {
  const collector = new StepEvidence();
  collector.add(consoleError(1, "Poll failed"));
  collector.add(click(2));
  collector.add(consoleError(3, "Poll failed"));

  expect(collector.snapshot()).toMatchObject({
    incomplete: false,
    events: [
      { kind: "console", seq: 1, occurrences: 2, lastSeq: 3 },
      { kind: "action", seq: 2 },
    ],
  });
});

it("summarizes repeated HTTP failures separately from successes at the same URL", () => {
  const collector = new StepEvidence();
  const url = "https://example.test/poll";
  collector.add(request(1, { url, status: 500 }));
  collector.add(request(2, { url, status: 200 }));
  collector.add(request(3, { url, status: 500, ms: 6 }));
  collector.add(request(4, { url, status: 404 }));

  const bundle = collector.snapshot();
  expect(bundle.incomplete).toBe(false);
  expect(bundle.omittedEvents).toBeUndefined();
  expect(bundle.events).toMatchObject([
    { seq: 1, status: 500, occurrences: 2, lastSeq: 3, maxMs: 6 },
    { seq: 2, status: 200 },
    { seq: 4, status: 404 },
  ]);
});

it("keeps a failed GET with no HTTP status even when polling traffic overflows", () => {
  const collector = new StepEvidence();
  const failed = request(100, { status: undefined, error: "Timeout" });
  const count = MAX_STEP_EVIDENCE_EVENTS + 12;
  for (let seq = 1; seq <= count; seq++) collector.add(seq === failed.seq ? failed : request(seq));

  const bundle = collector.snapshot();
  expect(bundle.incomplete).toBe(false);
  expect(bundle.events).toContainEqual(failed);
  expect(bundle.omittedEvents).toEqual({ network: 12 });
});

it("marks a failed request too large to fit as omitted and keeps the rest of the evidence", () => {
  const collector = new StepEvidence();
  collector.add(request(1, { url: `https://example.test/${"x".repeat(96_000)}`, status: 500 }));
  const undo = click(2);
  collector.add(undo);

  expect(collector.snapshot()).toEqual({
    incomplete: true,
    events: [undo],
    omittedEvents: { network: 1 },
  });
});

it("uses the first request that fits when the earliest background request is oversized", () => {
  const collector = new StepEvidence();
  collector.add(request(1, { url: `https://example.test/${"x".repeat(96_000)}` }));
  const count = MAX_STEP_EVIDENCE_EVENTS + 4;
  for (let seq = 2; seq <= count; seq++) collector.add(request(seq));

  const bundle = collector.snapshot();
  expect(bundle.incomplete).toBe(false);
  expect(bundle.events).toHaveLength(MAX_STEP_EVIDENCE_EVENTS);
  expect(bundle.events[0]).toEqual(request(2));
  expect(bundle.events.at(-1)).toEqual(request(count));
  expect(bundle.omittedEvents).toEqual({ network: 4 });
});
