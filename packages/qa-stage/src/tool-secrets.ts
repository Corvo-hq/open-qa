import { secretReferencePattern, type JsonObject } from "@corvo/qa-engine/protocol";
import { SecretRedactor } from "@corvo/qa-engine";

function mapStrings(value: JsonObject, map: (text: string) => string, mapKeys = true): JsonObject {
  function visit(item: JsonObject[string]): JsonObject[string] {
    if (typeof item === "string") return map(item);
    if (Array.isArray(item)) return item.map(visit);
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item).map(([key, child]) => [mapKeys ? map(key) : key, visit(child)])
      );
    }
    return item;
  }
  return visit(value) as JsonObject;
}

export function createToolSecrets(
  secrets: Readonly<Record<string, string>>,
  tokens: readonly string[],
  redactor = new SecretRedactor("***")
) {
  if (Object.values(secrets).some((value) => value.length < 3 || value.length > 4096))
    throw new Error("Secret values must contain between 3 and 4096 characters");
  redactor.add([...Object.values(secrets), ...tokens]);
  const redactText = (text: string) => redactor.text(text.replace(secretReferencePattern, "***"));
  return {
    redactor,
    redactText,
    redact: (value: JsonObject) =>
      redactor.json(
        mapStrings(value, (text) => text.replace(secretReferencePattern, "***"), false)
      ),
    resolve: (value: JsonObject) =>
      mapStrings(value, (text) =>
        text.replace(secretReferencePattern, (_match, name: string) => {
          if (!Object.hasOwn(secrets, name)) throw new Error("Unknown secret reference");
          return secrets[name]!;
        })
      ),
  };
}
