import { createHash } from "node:crypto";
import { emailAddress } from "./email-lease";
import type { Lease } from "./ports";
import type { JsonObject } from "./protocol";

export const RESOURCE_KINDS = [
  "app-user",
  "telegram-user",
  "telegram-group",
  "discord-channel",
  "email-inbox",
] as const;

export const PUBLIC_LEASE_FIELDS = new Set([
  "email",
  "workspace",
  "username",
  "chatId",
  "guildId",
  "channelId",
  "address",
]);

const CREDENTIAL_FIELD =
  /(?:token|password|pass|secret|credential|api[_-]?(?:key|hash)|auth(?:orization)?|cookie|session)$/i;

export function credentialSecrets(value: unknown, publicFields = true, explicit = false): string[] {
  if (typeof value === "string") return value.length >= (explicit ? 1 : 8) ? [value] : [];
  if (Array.isArray(value))
    return value.flatMap((item) => credentialSecrets(item, false, explicit));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) =>
    publicFields && PUBLIC_LEASE_FIELDS.has(key) && typeof item === "string"
      ? []
      : credentialSecrets(item, false, explicit || CREDENTIAL_FIELD.test(key))
  );
}

export function runMarker(runId: string): string {
  return `qa-${createHash("sha256").update(runId).digest("hex").slice(0, 16)}`;
}

// Only public account fields may enter an instruction. Credentials stay in hook context.
export function leaseVariables(
  lease?: Lease,
  flowLease?: Lease,
  actor?: string,
  marker?: string
): JsonObject {
  const result: JsonObject = {};
  for (const source of [flowLease, lease]) {
    for (const [name, value] of Object.entries(source?.resources ?? {})) {
      if (value && typeof value === "object" && !Array.isArray(value))
        Object.defineProperty(result, name, {
          value: Object.fromEntries(
            Object.entries(value).filter(([key]) => PUBLIC_LEASE_FIELDS.has(key))
          ),
          enumerable: true,
          configurable: true,
          writable: true,
        });
    }
    for (const allocation of source?.allocations ?? []) {
      if (actor && ![actor, "$flow"].includes(allocation.actor)) continue;
      const value = Object.fromEntries(
        Object.entries(allocation.value).filter(([key]) => PUBLIC_LEASE_FIELDS.has(key))
      );
      if (allocation.kind === "email-inbox" && actor && marker) {
        const address = value.address ?? value.email;
        if (typeof address === "string") {
          const derived = emailAddress(address, actor, marker);
          if (value.address) value.address = derived;
          if (value.email) value.email = derived;
        }
      }
      Object.defineProperty(result, allocation.kind, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      if (allocation.kind === "app-user") result.appUser = value.email ?? allocation.resource;
      if (allocation.kind === "telegram-group")
        result.telegram = {
          ...asObject(result.telegram),
          group: value.chatId ?? allocation.resource,
        };
      if (allocation.kind === "telegram-user")
        result.telegram = {
          ...asObject(result.telegram),
          user: value.username ?? allocation.resource,
        };
      if (allocation.kind === "discord-channel")
        result.discord = { channel: value.channelId ?? allocation.resource };
      if (allocation.kind === "email-inbox")
        result.email = { inbox: value.address ?? value.email ?? allocation.resource };
    }
  }
  return result;
}
function asObject(value: JsonObject[string]): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
