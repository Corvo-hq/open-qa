// Names used only to classify screenshot regions from browser storage.
const credentialLabel =
  /(?:[\w-]*(?:tokens?|cookies?|passwords?|secrets?|credentials?|jwt|authorization|authentication|storage[-_]?state|api[-_]?keys?|private[-_]?key|access[-_]?key|signing[-_]?key|encryption[-_]?key|seed[-_]?phrase|pass[-_]?phrase|pass[-_]?code|session[-_]?id)|session|auth|oauth|pwd|otp|sid|bearer)/i;
const credentialKey = new RegExp("^" + credentialLabel.source + "$", "i");

export function pixelStateSecrets(name: string, value: string) {
  const values = new Set<string>();
  const pending = [{ name, item: value as unknown, inherited: false }];
  while (pending.length) {
    const { name, item, inherited } = pending.pop()!;
    const named = credentialKey.test(name);
    const children = inherited || (named && name.toLowerCase() !== "session");
    if (item && typeof item === "object") {
      const pairName = "name" in item && typeof item.name === "string" ? item.name : "";
      for (const [key, child] of Object.entries(item))
        pending.push({
          name: key === "value" && credentialKey.test(pairName) ? pairName : key,
          item: child,
          inherited: children,
        });
      continue;
    }
    if (typeof item === "number" && (named || inherited) && String(item).length >= 8)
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
            pending.push({ name, item: parsed, inherited });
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
    if (structured || /^(?:https?:\/\/|\/)/i.test(scalar.trimStart())) continue;
    const bearer = /^Bearer\s+(\S+)$/i.exec(scalar);
    if (
      inherited ||
      named ||
      bearer ||
      /^eyJ[\w-]+\.(?:[\w-]+\.[\w-]*|[\w-]*\.[\w-]+\.[\w-]+\.[\w-]+)$/.test(scalar) ||
      (scalar.length >= 24 &&
        /^(?:(?:ya29\.|v4\.local\.)[\w-]+(?:\.[\w-]+)*|\d+:[\w-]+)$/.test(scalar))
    ) {
      if (bearer && !/^(?:https?:\/\/|\/)/i.test(bearer[1]!)) forms.add(bearer[1]!);
      for (const form of forms) if (form.length >= 8) values.add(form);
    }
  }
  return [...values];
}
