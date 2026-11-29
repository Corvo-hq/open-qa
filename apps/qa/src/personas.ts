import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { hasCode } from "./adapters/local-files";

const MAX_PERSONA_BYTES = 16 * 1024;

export const BUILTIN_PERSONAS: Readonly<Record<string, string>> = {
  default:
    "Use the product at a normal pace. Follow the current step carefully and describe anything confusing.",
  impatient:
    "Act like an impatient user. Click an enabled control repeatedly when it seems slow, and refresh when progress appears stuck. Stay within the current step and never repeat destructive or irreversible actions.",
  "multi-tab":
    "Act like a user who switches between the available views to compare information and check whether updates stay consistent. Use only views and tab tools provided by the stage; do not invent unavailable tools.",
  newcomer:
    "Act like a first-time user. Read labels and help text, explore the visible navigation, and describe confusing wording. Do not assume prior product knowledge.",
  keyboard:
    "Operate using only the keyboard through the provided tools: Tab, Shift+Tab, Enter, Space and arrow keys. Describe inaccessible controls instead of switching to mouse clicks.",
};

export async function loadPersonas(
  root: string,
  names: readonly string[]
): Promise<Record<string, string>> {
  const personas: Record<string, string> = {};
  for (const name of new Set(names)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) throw new Error("Invalid persona name");
    let text: string;
    try {
      const directory = join(root, "personas");
      const file = join(directory, `${name}.md`);
      if ((await lstat(directory)).isSymbolicLink())
        throw new Error("Persona symlinks are not supported");
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error("Persona must be a regular file");
        if (stat.size > MAX_PERSONA_BYTES)
          throw new Error(`Persona must not exceed ${MAX_PERSONA_BYTES} bytes`);
        // Bound the read as well as stat: a file may grow after it is opened.
        const buffer = Buffer.alloc(MAX_PERSONA_BYTES + 1);
        let bytes = 0;
        while (bytes < buffer.length) {
          const { bytesRead } = await handle.read(buffer, bytes, buffer.length - bytes);
          if (bytesRead === 0) break;
          bytes += bytesRead;
        }
        if (bytes > MAX_PERSONA_BYTES)
          throw new Error(`Persona must not exceed ${MAX_PERSONA_BYTES} bytes`);
        text = buffer.subarray(0, bytes).toString("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (hasCode(error, "ELOOP"))
        throw new Error("Persona symlinks are not supported", { cause: error });
      if (!hasCode(error, "ENOENT")) throw error;
      if (!Object.hasOwn(BUILTIN_PERSONAS, name))
        throw new Error(`Unknown persona: ${name}`, { cause: error });
      text = BUILTIN_PERSONAS[name];
    }
    if (!text.trim()) throw new Error(`Persona ${name} is empty`);
    personas[name] = text.trim();
  }
  return personas;
}
