/** Shared control vocabulary. Product, role and authentication copy stays in the consumer. */
export const ACTION = {
  clearFilters: "Clear filters",
  retry: "Retry",
  retrying: "Retrying…",
} as const;
export const STATE = {
  offline: "You're offline",
  stillLoading: "Still loading",
} as const;
export const STATES = {
  details: "Details",
  filteredEmpty: (object: string, filters: readonly string[]) =>
    `No ${object} match ${joinAnd(filters)}.`,
} as const;
export function joinAnd(parts: readonly string[]): string {
  if (parts.length <= 2) return parts.join(" and ");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}
