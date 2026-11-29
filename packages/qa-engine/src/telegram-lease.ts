import type { Lease } from "./ports";
import type { JsonObject } from "./protocol";

/** Credentials stay on the private conductor-to-stage channel. */
export function telegramLease(
  leases: readonly Lease[],
  actor: string,
  chat?: string | number
): { token: string; chatId: string | number } {
  const allocated = leases
    .flatMap((lease) => lease.allocations ?? [])
    .filter((item) => item.actor === actor || item.actor === "$flow");
  const bots = allocated.filter((item) => item.kind === "telegram-user");
  const groups = allocated.filter((item) => item.kind === "telegram-group");
  if (bots.length > 1 || groups.length > 1)
    throw new Error("Telegram views require exactly one QA bot and group per actor");
  const legacy = leases
    .filter((lease) => lease.actor === actor || lease.actor === "$flow")
    .flatMap((lease) => Object.values(lease.resources))
    .filter(
      (value): value is JsonObject =>
        value !== null && typeof value === "object" && !Array.isArray(value)
    );
  const paired = legacy.filter(
    (value) =>
      typeof value.token === "string" &&
      typeof value.username === "string" &&
      (typeof value.chatId === "string" || typeof value.chatId === "number")
  );
  if ((!bots.length || !groups.length) && chat === undefined && paired.length > 1)
    throw new Error("Telegram views require exactly one legacy QA resource per actor");
  // A view naming its own chat, like a DM, can use a bot resource without a group; Telegram bot usernames end in "bot".
  const direct =
    chat === undefined || paired.length > 0
      ? []
      : legacy.filter(
          (value) =>
            typeof value.token === "string" &&
            typeof value.username === "string" &&
            /bot$/i.test(value.username) &&
            value.chatId === undefined
        );
  if (!bots.length && (paired.length > 1 || direct.length > 1))
    throw new Error("Telegram views require exactly one legacy QA resource per actor");
  const bot = bots[0]?.value ?? paired[0] ?? direct[0];
  const chatId = chat ?? (groups[0]?.value ?? paired[0])?.chatId;
  if (
    typeof bot?.token !== "string" ||
    bot.token.length < 6 ||
    !(typeof chatId === "number" || (typeof chatId === "string" && chatId.length > 0))
  )
    throw new Error(
      "Telegram requires leased telegram-user.token and telegram-group.chatId, or a view chat"
    );
  return { token: bot.token, chatId };
}
