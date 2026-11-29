export function publicReportUrl(
  value: string | undefined,
  origins: readonly string[]
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/[a-z\d/_.-]*$/i.test(url.pathname) ||
      /(?:^|\/)(?:token|tokens|secret|secrets|internal|private|tmp|home|etc|\.ssh|\.env)(?:\/|\.|$)/i.test(
        url.pathname
      ) ||
      !/^[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(url.hostname) ||
      /(?:^|\.)(?:localhost|local|internal|lan|home|corp|arpa|onion|test|invalid)$|^[\d.]+$/i.test(
        url.hostname
      ) ||
      !origins.includes(url.origin)
    )
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}
