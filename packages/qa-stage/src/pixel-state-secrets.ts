// Pixel redaction is narrower than text evidence: preserve ordinary page data
// for visual assertions while masking registered credentials and their forms.
export function pixelStateSecrets(name: string, value: string, cookie = false) {
  const values = new Set<string>();
  const pending: { name: string; item: unknown }[] = [{ name, item: value }];
  while (pending.length) {
    const { name, item } = pending.pop()!;
    if (item && typeof item === "object") {
      for (const [key, child] of Object.entries(item))
        pending.push({ name: Array.isArray(item) ? name : key, item: child });
      continue;
    }
    if (typeof item !== "string" || item.length < 8) continue;
    const forms = [item];
    if (item.includes("%")) {
      try {
        const decoded = decodeURIComponent(item);
        if (decoded !== item) forms.push(decoded);
      } catch {
        // Keep the original form when percent escapes are malformed.
      }
    }
    const words = name.replace(/([a-z])([A-Z])/g, "$1_$2");
    const named =
      /token|password|secret|session|credential|jwt/i.test(name) ||
      /(?:^|[^a-z])(?:key|auth)(?:$|[^a-z])|(?:api|private|public|access|signing|encryption)key$|authorization|authentication/i.test(
        words
      );
    const credential =
      cookie ||
      named ||
      forms.some((form) => {
        if (/^eyJ[\w-]+\.[\w.-]+$/.test(form)) return true;
        if (form.length < 24 || !/^[\w+/=-]+$/.test(form)) return false;
        const diversity = new Set(form.slice(0, 128)).size;
        if (diversity < 8) return false;
        return (
          /^[\da-f]+$/i.test(form) ||
          (/\d/.test(form) && /[a-z]/i.test(form)) ||
          (/[A-Z]/.test(form) && /[a-z]/.test(form)) ||
          (form.length >= 32 && diversity >= 16)
        );
      });
    for (const form of forms) {
      if (credential && form.length >= 8) values.add(form);
      if (/^\s*[[{]/.test(form)) {
        try {
          pending.push({ name, item: JSON.parse(form) });
        } catch {
          // Treat malformed JSON as a plain string.
        }
      }
    }
  }
  return [...values];
}
