import { expect, it } from "vitest";
import { projectRun } from "./projection";
import { runEventSchema } from "@corvo/qa-engine/protocol";
import { usageCost, usageSections } from "./usage";
it("does not label absent usage as legacy data", () => {
  const p = projectRun([]);
  expect(usageSections(p.usage, "login", p.usageBreakdown)).toEqual([
    { label: "", usage: null, access: "login" },
  ]);
});

it("does not invent an empty main-flow group alongside unattributed legacy usage", () => {
  const p = projectRun([
    runEventSchema.parse({
      kind: "usage",
      seq: 1,
      t: 0,
      by: "agent",
      inputTokens: 5,
      outputTokens: 1,
      costUsd: 0.006508,
    }),
  ]);
  const sections = usageSections(p.usage, "login", p.usageBreakdown);
  expect(sections).toHaveLength(1);
  expect(sections[0]).toMatchObject({
    label: "Recorded usage (source not recorded)",
    usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.006508 },
  });
});

it("distinguishes missing, subscription, known zero and partial unknown cost", () => {
  expect(usageCost(null, "env")).toBe("Not recorded");
  const usage = { inputTokens: 5, outputTokens: 1, costUsd: null };
  expect(usageCost(usage, "login")).toBe("Subscription");
  expect(usageCost(usage, "env")).toBe("Cost unknown");
  expect(usageCost({ ...usage, costUsd: 0 }, "env")).toBe("$0.000000");
  expect(usageCost({ ...usage, costUsd: 0.1, costUnknown: true }, "login")).toBe(
    "Cost unknown (known subtotal $0.100000)"
  );
});

// Sources are explicit because actors can interleave and heal results arrive later.
it("separates subscription and heal usage without guessing legacy attribution", () => {
  const events = [
    { kind: "usage", source: "main", billing: "subscription", inputTokens: 12, outputTokens: 3 },
    {
      kind: "usage",
      source: "heal",
      billing: "metered",
      inputTokens: 7,
      outputTokens: 2,
      costUsd: 0.006508,
    },
    { kind: "usage", source: "main", billing: "subscription", inputTokens: 8, outputTokens: 1 },
    {
      kind: "usage",
      source: "heal",
      billing: "metered",
      inputTokens: 2,
      outputTokens: 1,
      costUnknown: true,
    },
    { kind: "usage", inputTokens: 5, outputTokens: 1, costUsd: 0 },
  ].map((e, i) => runEventSchema.parse({ ...e, seq: i + 1, t: i, by: "agent" }));
  const p = projectRun(events);
  expect(p.usage).toMatchObject({
    inputTokens: 34,
    outputTokens: 8,
    costUsd: 0.006508,
    costUnknown: true,
  });
  expect(p.usageBreakdown).toEqual([
    {
      source: "main",
      billing: "subscription",
      usage: { inputTokens: 20, outputTokens: 4, costUsd: null },
    },
    {
      source: "heal",
      billing: "metered",
      usage: { inputTokens: 9, outputTokens: 3, costUsd: 0.006508, costUnknown: true },
    },
    { source: null, billing: null, usage: { inputTokens: 5, outputTokens: 1, costUsd: 0 } },
  ]);
  expect(usageSections(p.usage, "login", p.usageBreakdown).map((s) => s.label)).toEqual([
    "Main flow Subscription",
    "Self-heal API",
    "Recorded usage (source not recorded)",
  ]);
  expect(usageSections(p.usage, "login")[0].label).toBe("Recorded usage (source not recorded)");
});
