import type { RunUsage, BatchUsage } from "./protocol";

import type { ModelBudgetSummary } from "./ports/stores";

export function withModelBudget(usage: RunUsage, summary: ModelBudgetSummary): RunUsage {
  const { costUnknown: _estimated, ...measured } = usage;
  return {
    ...measured,
    costUsd: summary.spentUsd,
    ...(summary.reservedUsd > 0 && { costUnknown: true }),
  };
}

const fields = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
  "actions",
  "minutes",
  "e2bMinutes",
] as const;

/** Public dollar values use six decimal places; accounting and budget checks stay unrounded. */
export function publicRunUsage<T extends RunUsage>(usage: T): T {
  return {
    ...usage,
    ...(usage.costUsd !== undefined && { costUsd: Number(usage.costUsd.toFixed(6)) }),
  };
}

export function sumRunUsage(samples: readonly RunUsage[]): BatchUsage {
  const total: RunUsage = {
    inputTokens: 0,
    outputTokens: 0,
    actions: 0,
    minutes: 0,
  };
  for (const sample of samples) {
    if (sample.costUnknown) total.costUnknown = true;
    for (const field of fields)
      if (sample[field] !== undefined) total[field] = (total[field] ?? 0) + sample[field];
  }
  return publicRunUsage({
    ...total,
    costUnavailableRuns: samples.filter(
      (sample) => sample.costUsd === undefined || sample.costUnknown
    ).length,
  });
}

/** Caller supplies newest-first observations of the same flow, including failed attempts. */
export function medianRunUsage(history: readonly RunUsage[]): RunUsage | undefined {
  const samples = history.slice(0, 5);
  if (!samples.length) return undefined;
  const result: RunUsage = {
    ...(samples.some((sample) => sample.costUnknown) && { costUnknown: true }),
    inputTokens: 0,
    outputTokens: 0,
    actions: 0,
    minutes: 0,
  };
  for (const field of fields) {
    const values = samples
      .flatMap((sample) => (sample[field] === undefined ? [] : [sample[field]]))
      .sort((a, b) => a - b);
    if (!values.length) continue;
    const middle = Math.floor(values.length / 2);
    const median =
      values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
    result[field] = ["costUsd", "minutes", "e2bMinutes"].includes(field)
      ? median
      : Math.ceil(median);
  }
  return result;
}
