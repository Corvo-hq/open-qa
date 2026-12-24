import { credentialSecrets } from "./lease-variables";

export const PUBLIC_ENV_KEYS = new Set([
  "QA_TARGET_ENV",
  "QA_WEB_URL",
  "QA_AGENT_SERVER_URL",
  "QA_LITELLM_BASE_URL",
  "QA_GMAIL_ADDRESS",
  "QA_DISCORD_GUILD_ID",
  "QA_DISCORD_CHANNEL_ID",
  "QA_ENV_FILE",
]);
const PUBLIC_INDEXED_ENV_KEY = /^QA_TELEGRAM_(?:BOT_\d+_USERNAME|GROUP_\d+_CHAT_ID)$/;
const PRIVATE_ENV_KEY = /(?:TOKEN|PASSWORD|SECRET|API_KEY)$/;

// Unclassified env flags/aliases are not reliable secret identifiers. Explicit
// subscription tokens and selected system credentials are masked at every length.
export function privateEnvSecrets(
  env: Readonly<Record<string, string | undefined>>,
  publicEnv: readonly string[] = []
): string[] {
  const publicKeys = new Set([...PUBLIC_ENV_KEYS, ...publicEnv]);
  return Object.entries(env)
    .filter(([key]) => !publicKeys.has(key) && !PUBLIC_INDEXED_ENV_KEY.test(key))
    .flatMap(([key, value]) => {
      if (key === "QA_RESOURCES" || key === "QA_RESOURCE_POOLS") {
        try {
          const resources: unknown = JSON.parse(value ?? "{}");
          if (!resources || typeof resources !== "object") return [];
          return Object.values(resources).flatMap((resource: unknown) =>
            key === "QA_RESOURCE_POOLS" && resource && typeof resource === "object"
              ? Object.values(resource).flatMap((item: unknown) => credentialSecrets(item))
              : credentialSecrets(resource)
          );
        } catch {
          return value ? [value] : [];
        }
      }
      return value && value.length >= (PRIVATE_ENV_KEY.test(key) ? 1 : 8) ? [value] : [];
    });
}
