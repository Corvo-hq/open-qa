import { credentialKey, credentialLabel, pixelStateSecrets } from "./pixel-state-secrets";
import { providerKeyPattern } from "@corvo/qa-engine/model-settings";
import type { JsonObject } from "@corvo/qa-engine/protocol";

export interface RedactionOptions {
  condition?: boolean;
  full?: boolean;
}

// Browser state also contains flags, locales and counters. Treat only longer
// strings as opaque secrets, including string leaves inside serialized sessions.
export function replayStorageSecrets(
  { name, value }: { name: string; value: string },
  cookie = false
): string[] {
  const values = new Set(pixelStateSecrets(name, value, cookie));
  if (value.length >= 8) values.add(value);
  const visit = (item: unknown, depth: number) => {
    if (typeof item === "string" && item.length >= 8) values.add(item);
    if (depth >= 16 || item === null || typeof item !== "object") return;
    for (const child of Object.values(item)) visit(child, depth + 1);
  };
  try {
    visit(JSON.parse(value), 0);
  } catch {
    // Most cookie and localStorage values are plain strings.
  }
  return [...values];
}

// Compact JWTs with a JSON header, including the five-part encrypted form.
const compactJwt =
  /\beyJ[A-Za-z0-9_-]+\.(?:[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)/g;
const redactJwt = (text: string) => text.replace(compactJwt, "[credentials omitted]");

const labelledCredential = new RegExp(
  String.raw`\b(?:bearer\s+\S+|${credentialLabel.source}["']?\s*[=:]\s*(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}]+))`,
  "gi"
);

export function redactExpectEvidence(
  value: JsonObject[string],
  secrets: Iterable<string>,
  options: RedactionOptions = {}
): JsonObject[string] {
  const values = [...new Set(secrets)]
    .filter(Boolean)
    .flatMap((value) => {
      const forms = [value, JSON.stringify(value).slice(1, -1)];
      try {
        forms.push(encodeURIComponent(value));
      } catch {
        // localStorage may contain lone UTF-16 surrogates; raw/JSON forms still redact them.
      }
      return forms;
    })
    .sort((a, b) => b.length - a.length);
  const text = (value: string) => {
    let safe = value.replace(/https?:\/\/[^\s"'<>]+/g, (raw) => {
      try {
        const url = new URL(raw);
        url.username = "";
        url.password = "";
        if (options.condition) {
          for (const key of [...url.searchParams.keys()])
            if (credentialKey.test(key)) url.searchParams.set(key, "***");
        } else {
          url.search = "";
          url.hash = "";
        }
        return url.href;
      } catch {
        return "[URL omitted]";
      }
    });
    for (const secret of values) safe = safe.replaceAll(secret, "***");
    safe = redactJwt(safe)
      .replace(new RegExp(providerKeyPattern.source, "g"), "[credentials omitted]")
      .replace(/\{\{secrets\.[^{}]+\}\}/g, "***")
      .replace(labelledCredential, "[credentials omitted]");
    return options.condition || options.full ? safe : safe.slice(0, 1000);
  };
  const visit = (item: JsonObject[string]): JsonObject[string] => {
    if (typeof item === "string") return text(item);
    if (Array.isArray(item))
      return (options.condition || options.full ? item : item.slice(0, 50)).map(visit);
    if (item !== null && typeof item === "object")
      return Object.fromEntries(
        Object.entries(item).map(([key, child]) => [
          text(key),
          credentialKey.test(key) ? "***" : visit(child),
        ])
      );
    return item;
  };
  return visit(value);
}
