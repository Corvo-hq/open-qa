import { execFile } from "node:child_process";
import { promisify } from "node:util";

const CHECK_ARGUMENT = "--open-qa-wrapper-check";
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function wrapperScript(nodePath: string) {
  const supervisor = new URL("./supervisor.mjs", import.meta.url).href;
  const source = `if (process.argv[2] !== ${JSON.stringify(CHECK_ARGUMENT)}) await import(${JSON.stringify(supervisor)});`;
  // Node's eval mode keeps $0 as argv[1], which the supervisor uses for its config/marker.
  return `#!/bin/sh\nexec ${shellQuote(nodePath)} --input-type=module --eval ${shellQuote(source)} "$0" "$@"\n`;
}

export async function checkWrapper(
  wrapper: string,
  env: Record<string, string>,
  signal?: AbortSignal
): Promise<void> {
  try {
    await promisify(execFile)(wrapper, [CHECK_ARGUMENT], { env, signal, timeout: 10_000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EACCES")
      throw new Error(
        "Codex QA cannot execute its temporary wrapper; set TMPDIR to a writable directory on an executable filesystem and check execute permissions (noexec mounts are unsupported)",
        { cause: error }
      );
    throw error;
  }
}
