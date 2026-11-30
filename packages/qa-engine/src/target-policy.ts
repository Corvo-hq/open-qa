export function isProtectedTarget(name: string, target: { prodSafeOnly?: boolean }): boolean {
  return name === "prod" || target.prodSafeOnly === true;
}

/** Exact host or dot-bounded subdomains; *.example.test excludes the apex. */
export function hostMatches(pattern: string, hostname: string): boolean {
  pattern = pattern.toLowerCase();
  hostname = hostname.toLowerCase();
  return pattern.startsWith("*.") ? hostname.endsWith(pattern.slice(1)) : hostname === pattern;
}

/** Host allow lists inherit the target's protocol and effective port. */
export function targetAllowsUrl(
  target: { url: string; allow: readonly string[] },
  value: string
): boolean {
  const base = new URL(target.url);
  const url = new URL(value);
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    url.protocol === base.protocol &&
    url.port === base.port &&
    target.allow.some((pattern) => hostMatches(pattern, url.hostname))
  );
}
