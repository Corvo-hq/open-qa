import type { RrwebEvent } from "@corvo/qa-engine/protocol";

export type ReportAssets = Record<string, { mime: string; content: string; css: boolean }>;

// The HTML carries each resource once. Short, shared URLs also keep replay snapshots small.
export function materializeResources(resources: ReportAssets) {
  const urls = new Map<string, string>();
  const active = new Set<string>();
  const replace = (value: string): string => value.replace(/open-qa-asset:\d+/g, address);
  function address(key: string): string {
    const cached = urls.get(key);
    if (cached) return cached;
    const resource = resources[key];
    if (!resource || active.has(key)) return "data:,";
    active.add(key);
    const body = resource.css
      ? replace(resource.content)
      : Uint8Array.from(atob(resource.content), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([body], { type: resource.mime }));
    urls.set(key, url);
    active.delete(key);
    return url;
  }
  function visit(value: unknown): unknown {
    if (typeof value === "string") return replace(value);
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, visit(entry)]));
    return value;
  }
  return {
    rewrite: (event: RrwebEvent) => visit(event) as RrwebEvent,
    destroy: () => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
    },
  };
}
