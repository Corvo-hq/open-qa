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
