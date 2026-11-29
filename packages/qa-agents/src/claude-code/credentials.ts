import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const credentialsSchema = z.looseObject({
  claudeAiOauth: z
    .looseObject({ accessToken: z.string().min(1), expiresAt: z.number().optional() })
    .optional(),
});

export interface InheritedLogin {
  accessToken: string;
  expiresAt?: number;
}

// Takes only the access token. A copy that refreshed would rotate the refresh token and
// log the developer's own CLI out, so the token has to outlive the run instead.
export async function readInheritedLogin(
  configDir: string,
  minValidityMs: number,
  now = Date.now()
): Promise<InheritedLogin> {
  const file = path.join(configDir, ".credentials.json");
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const keychain =
      process.platform === "darwin"
        ? " On macOS the login lives in the Keychain, which inherit-login cannot read yet;"
        : "";
    throw new Error(
      `No Claude Code login at ${file}.${keychain} run \`claude\` to log in, or pass env access with CLAUDE_CODE_OAUTH_TOKEN from \`claude setup-token\``,
      { cause: error }
    );
  }
  const json = parseJson(raw);
  // The parser's message quotes the input, which holds the token, so it is not kept as a cause.
  if (json === undefined) throw new Error(`${file} is not valid JSON`);
  const oauth = credentialsSchema.safeParse(json).data?.claudeAiOauth;
  if (!oauth) throw new Error(`${file} has no Claude subscription login (claudeAiOauth)`);
  if (oauth.expiresAt !== undefined && oauth.expiresAt - now < minValidityMs) {
    const minutes = Math.floor((oauth.expiresAt - now) / 60_000);
    throw new Error(
      `The Claude Code login token expires in ${minutes} min, less than this run may take; run any \`claude\` command to refresh it, or use a \`claude setup-token\` token`
    );
  }
  return { accessToken: oauth.accessToken, expiresAt: oauth.expiresAt };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
