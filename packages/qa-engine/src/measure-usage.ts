import type { Usage } from "./protocol";
export function measureUsage(usage: Usage, billing?: Usage["billingMode"]) {
  const { costUsd, costUnknown, costUnknownReason, billingMode, model, ...tokens } = usage;
  billing = billingMode ?? billing;
  const unpriced = billing !== "subscription" && (costUnknown || costUsd === undefined);
  const measured = {
    ...tokens,
    ...(billing !== "subscription" && costUsd !== undefined ? { costUsd } : {}),
    ...(unpriced ? { costUnknown: true as const } : {}),
  };
  return { billing, measured, costUnknownReason, model };
}
