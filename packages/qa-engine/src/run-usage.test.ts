import { expect, it } from "vitest";
import { runUsageSchema, type RunUsage } from "./protocol";
import { sumRunUsage, medianRunUsage } from "./run-usage";

it("does not present a partially priced batch or estimate as fully known", () => {
  const base: RunUsage = {
    inputTokens: 10,
    outputTokens: 2,
    actions: 1,
    minutes: 1,
    e2bMinutes: 0,
  };
  const samples = [
    { ...base, costUsd: 0 },
    { ...base, costUsd: 0.2, costUnknown: true as const },
    base,
  ];
  expect(sumRunUsage(samples)).toMatchObject({
    costUsd: 0.2,
    costUnknown: true,
    costUnavailableRuns: 2,
  });
  expect(medianRunUsage(samples)).toMatchObject({ costUsd: 0.1, costUnknown: true });
  expect(sumRunUsage([samples[0]])).toMatchObject({ costUsd: 0, costUnavailableRuns: 0 });
  expect(sumRunUsage([base]).costUsd).toBeUndefined();
});

it("accepts generic usage without vendor metrics and aggregates only observed E2B measurements", () => {
  const generic = { inputTokens: 1, outputTokens: 2, actions: 3, minutes: 4 };
  expect(runUsageSchema.parse(generic)).toEqual(generic);
  expect(sumRunUsage([generic])).not.toHaveProperty("e2bMinutes");
  expect(medianRunUsage([generic])).not.toHaveProperty("e2bMinutes");
  expect(sumRunUsage([generic, { ...generic, e2bMinutes: 2 }]).e2bMinutes).toBe(2);
  expect(runUsageSchema.safeParse({ ...generic, e2bMinutes: -1 }).success).toBe(false);
});
