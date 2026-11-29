import { expect, it } from "vitest";
import { reportData } from "./data";

import { fixtureEvents as events } from "./testing/fixture-events";
import { runEventSchema } from "@corvo/qa-engine/protocol";

it("derives verdict, failure seek, evidence and panels only from the event log", () => {
  expect(reportData(events)).toMatchSnapshot();
});
it("lists what every lane waited for in a deadlock", () => {
  const lanes = [
    { actor: "alice", step: "ask", waitsFor: ["signal bob.ready"] },
    { actor: "bob", waitsFor: [] },
  ];
  expect(reportData(events).deadlock).toBeNull();
  expect(
    reportData([...events, { seq: 999, t: 99_999, by: "conductor", kind: "deadlock", lanes }])
      .deadlock
  ).toEqual(lanes);
});
it("does not invent a passed verdict or zero usage for interrupted logs", () => {
  expect(reportData(events.slice(0, 6))).toMatchObject({
    verdict: "incomplete",
    usage: null,
    steps: [{ status: "incomplete" }],
  });
});

it("projects the marker and public resource identities, including flow-owned leases", () => {
  const marker = "qa-0123456789abcdef";
  const resources = [
    { actor: "alice", kind: "app-user", resource: "qa-3" },
    { actor: "$flow", kind: "telegram-group", resource: "group-1" },
  ];
  const acquired = runEventSchema.parse({
    seq: 2,
    t: 1,
    by: "conductor",
    kind: "lease_acquired",
    leaseId: "lease-1",
    expiresAt: 3600000,
    resources,
  });
  expect(reportData([runEventSchema.parse({ ...events[0]!, marker }), acquired])).toMatchObject({
    marker,
    leases: resources,
  });
});
