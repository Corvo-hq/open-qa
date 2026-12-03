const id = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export function validId(value: string): boolean {
  return id.test(value);
}
export function validViewId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) && !value.includes("..");
}
export type StudioSection = "runs" | "flows" | "settings" | "design";
export type LinkQuery = {
  t?: number;
  step?: string;
  view?: string;
  tab?: string;
  q?: string;
  flow?: string;
  target?: string;
  missingTarget?: string;
  result?: string;
  date?: string;
  suite?: string;
  tag?: string;
};
export function studioUrl(
  projectId: string,
  section: StudioSection,
  resource?: string,
  query: LinkQuery = {}
) {
  if (!validId(projectId) || (resource && !validId(resource)))
    throw new Error("Invalid Studio identifier");
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (
      key === "t"
        ? !Number.isSafeInteger(value) || Number(value) < 0
        : typeof value !== "string" || value.length > 256
    )
      throw new Error("Invalid Studio query");
    if (
      (key === "step" && !validId(String(value))) ||
      (key === "view" && !validViewId(String(value)))
    )
      throw new Error("Invalid Studio identifier");
    params.set(key, String(value));
  }
  return `/projects/${projectId}/${section}${resource ? `/${resource}` : ""}${params.size ? `?${params}` : ""}`;
}
function legalQuery(params: URLSearchParams): LinkQuery {
  const result: LinkQuery = {};
  for (const key of [
    "t",
    "step",
    "view",
    "tab",
    "q",
    "flow",
    "target",
    "missingTarget",
    "result",
    "date",
    "suite",
    "tag",
  ] as const) {
    const value = params.get(key);
    if (value === null) continue;
    if (key === "t") {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new Error("Invalid time");
      result.t = Number(value);
    } else result[key] = value;
  }
  return result;
}
export function safeNext(value: string, projectId: string): string | null {
  if (!value.startsWith(`/projects/${projectId}/`) || /[\\#]/.test(value)) return null;
  const [pathname] = value.split("?");
  if (pathname.includes("%")) return null;
  const parts = pathname.split("/");
  if (
    parts.length < 4 ||
    parts.length > 5 ||
    !["runs", "flows", "settings", "design"].includes(parts[3]) ||
    (parts[4] && !validId(parts[4]))
  )
    return null;
  try {
    return studioUrl(
      projectId,
      parts[3] as StudioSection,
      parts[4],
      legalQuery(new URL(value, "http://local").searchParams)
    );
  } catch {
    return null;
  }
}
export function legacyRedirect(value: string, projectId?: string): string | null {
  if (!projectId) return null;
  const match = /^\/(runs|flows)(?:\/([A-Za-z0-9][A-Za-z0-9_-]{0,127}))?(\?.*)?$/.exec(value);
  if (!match) return null;
  try {
    return studioUrl(
      projectId,
      match[1] as StudioSection,
      match[2],
      legalQuery(new URL(value, "http://local").searchParams)
    );
  } catch {
    return null;
  }
}
