import type { RunProjection } from "./projection";

export function usageCost(usage: RunProjection["usage"], access?: "login" | "env" | null) {
  if (!usage) return "Not recorded";
  if (usage.costUnknown)
    return `Cost unknown${usage.costUsd != null ? ` (known subtotal $${usage.costUsd.toFixed(6)})` : ""}`;
  if (usage.costUsd != null) return `$${usage.costUsd.toFixed(6)}`;
  return access === "login" ? "Subscription" : "Cost unknown";
}
export function modelAccessLabel(access: "login" | "env" | null) {
  return access === "login" ? "Subscription login" : access === "env" ? "API" : "Not recorded";
}

// Legacy events cannot be attributed from step/actor or late heal_result events.
export function usageSections(
  usage: RunProjection["usage"],
  access?: RunProjection["modelAccess"],
  breakdown?: RunProjection["usageBreakdown"]
) {
  if (!breakdown?.length)
    return [{ label: usage ? "Recorded usage (source not recorded)" : "", usage, access }];
  const names = { main: "Main flow", heal: "Self-heal", judge: "Judge", reviewer: "Reviewer" };
  const sections = breakdown.map((group) => ({
    label: group.source
      ? `${names[group.source]} ${group.billing === "subscription" ? "Subscription" : group.billing === "metered" ? "API" : "(billing not recorded)"}`
      : "Recorded usage (source not recorded)",
    usage: group.usage as RunProjection["usage"],
    access:
      group.billing === "subscription"
        ? ("login" as const)
        : group.billing === "metered"
          ? ("env" as const)
          : null,
  }));
  if (!breakdown.some((group) => group.source === "main" || group.source === null))
    sections.unshift({
      label:
        access === "login"
          ? "Main flow Subscription"
          : access === "env"
            ? "Main flow API"
            : "Main flow",
      usage: null,
      access: access ?? null,
    });
  return sections;
}
