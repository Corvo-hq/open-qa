// Use the same vocabulary for storage keys, URL parameters and credential labels.
export const credentialLabel =
  /(?:[\w-]*(?:tokens?|cookies?|passwords?|secrets?|credentials?|jwt|authorization|authentication|storage[-_]?state|api[-_]?keys?|private[-_]?key|access[-_]?key|signing[-_]?key|encryption[-_]?key|seed[-_]?phrase|pass[-_]?phrase|pass[-_]?code|session[-_]?id)|session|auth|oauth|pwd|otp|sid|bearer)/i;
export const credentialKey = new RegExp("^" + credentialLabel.source + "$", "i");

function opaque(value: string) {
  if (value.length < 24 || !/^[\w+/.=:-]+$/.test(value)) return false;
  if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)) return false;
  if (/^(?:[a-z]+|\d+)(?:[-_.](?:[a-z]+|\d+))+$/i.test(value)) return false;
  const sample = value.slice(0, 512);
  const counts = new Map<string, number>();
  for (const c of sample) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) {
    const p = n / sample.length;
    entropy -= p * Math.log2(p);
  }
  return entropy >= (/^[\da-f]+$/i.test(value) ? 3.4 : 3.9);
}

export function pixelStateSecrets(name: string, value: string, cookie = false, configured = false) {
  const values = new Set<string>(configured ? [value] : []);
  const pending = [{ name, item: value as unknown, inherited: configured, cookie }];
  while (pending.length) {
    const { name, item, inherited, cookie } = pending.pop()!;
    const named = credentialKey.test(name);
    const children = inherited || (named && name.toLowerCase() !== "session");
    if (item && typeof item === "object") {
      const pairName = "name" in item && typeof item.name === "string" ? item.name : "";
      for (const [key, child] of Object.entries(item))
        pending.push({
          name: key === "value" && credentialKey.test(pairName) ? pairName : key,
          item: child,
          inherited: children,
          cookie: false,
        });
      continue;
    }
    if (
      typeof item === "number" &&
      (named || inherited) &&
      (configured || String(item).length >= 8)
    )
      values.add(String(item));
    if (typeof item !== "string") continue;
    const forms = new Set([item]);
    let scalar = item;
    let structured = false;
    while (true) {
      const trimmed = scalar.trim();
      if (/^["[{]/.test(trimmed)) {
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (typeof parsed === "object" && parsed !== null) {
            pending.push({ name, item: parsed, inherited, cookie: false });
            structured = true;
            break;
          }
          if (typeof parsed === "string" && !forms.has(parsed)) {
            forms.add(parsed);
            scalar = parsed;
            continue;
          }
        } catch {
          // A quoted cookie may contain non-JSON escapes.
        }
      }
      if (trimmed.length >= 2 && /^['"]/.test(trimmed) && trimmed.at(-1) === trimmed[0]) {
        scalar = trimmed.slice(1, -1);
      } else if (scalar.includes("%")) {
        try {
          scalar = decodeURIComponent(scalar);
        } catch {
          break;
        }
      } else break;
      if (forms.has(scalar)) break;
      forms.add(scalar);
    }
    if (structured) continue;
    const bearer = /^Bearer\s+(\S+)$/i.exec(scalar);
    if (
      cookie ||
      inherited ||
      named ||
      bearer ||
      /^eyJ[\w-]+\.[\w.-]+$/.test(scalar) ||
      opaque(scalar)
    ) {
      if (bearer) forms.add(bearer[1]!);
      for (const form of forms) if (configured || form.length >= 8) values.add(form);
    }
  }
  return [...values];
}
