import { open } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { hasCode, noFollowRead } from "./local-files.ts";

export async function readLocalEnv(qaRoot: string): Promise<Record<string, string | undefined>> {
  const file = join(qaRoot, ".env.local");
  let content: string;
  try {
    const handle = await open(file, noFollowRead);
    try {
      const stat = await handle.stat();
      if (!stat.isFile())
        throw new Error(`Expected a regular local QA environment file at ${file}`);
      if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
        throw new Error(`QA credentials must be private; run chmod 600 ${JSON.stringify(file)}`);
      content = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof Error && !("code" in error)) throw error;
    if (hasCode(error, "ENOENT"))
      throw new Error(
        `Cannot read ${file}; create the local QA resource configuration before running`,
        { cause: error }
      );
    throw new Error(`Cannot read local QA configuration at ${file}`, { cause: error });
  }
  try {
    return parseEnv(content);
  } catch {
    // Parser errors may include secret contents, unlike filesystem errors above.
    throw new Error(`Invalid dotenv configuration at ${file}`);
  }
}
