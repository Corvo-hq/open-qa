import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const authSchema = z.object({
  auth_mode: z.literal("chatgpt"),
  tokens: z.object({
    access_token: z.string().min(1),
    id_token: z.string().min(1),
    account_id: z.string().optional(),
  }),
});

export async function readInheritedLogin(
  directory: string,
  minValidityMs: number,
  now = Date.now()
) {
  let source: string;
  try {
    source = await readFile(join(directory, "auth.json"), "utf8");
  } catch {
    throw new Error("No Codex login found; run codex login first");
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new Error("Codex auth.json is not valid JSON");
  }
  const parsed = authSchema.safeParse(value);
  if (!parsed.success)
    throw new Error("Codex requires a ChatGPT subscription login; run codex login");
  const tokens = parsed.data.tokens;
  let expiresAt: number | undefined;
  try {
    const claims = JSON.parse(
      Buffer.from(tokens.access_token.split(".")[1] ?? "", "base64url").toString("utf8")
    ) as { exp?: unknown };
    if (typeof claims.exp === "number" && Number.isFinite(claims.exp))
      expiresAt = claims.exp * 1000;
  } catch {
    /* Unverifiable credentials must not trigger refresh in the isolated copy. */
  }
  if (expiresAt === undefined || !Number.isFinite(expiresAt))
    throw new Error(
      "Codex access token has no readable expiry; use a supported Codex ChatGPT login"
    );
  if (expiresAt - now < minValidityMs)
    throw new Error(
      "Refresh your Codex subscription login with codex before running QA (at least 30 minutes remaining is required)"
    );
  return {
    authJson: JSON.stringify({
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: { ...tokens, refresh_token: "" },
      last_refresh: new Date(now).toISOString(),
    }),
    secrets: [tokens.access_token, tokens.id_token],
  };
}
