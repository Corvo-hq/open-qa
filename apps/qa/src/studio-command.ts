import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export async function studioCommand(options: {
  root?: string;
  port?: string;
  readyTimeout?: string;
  open?: boolean;
}): Promise<number> {
  const args: string[] = [];
  for (const [key, value] of [
    ["--root", options.root],
    ["--port", options.port],
    ["--ready-timeout", options.readyTimeout],
  ])
    if (value) args.push(key!, value);
  if (options.open === false) args.push("--no-open");
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.resolve("@corvo/qa-studio/cli")), ...args],
    { stdio: ["inherit", "inherit", "inherit", "ipc"] }
  );
  const stop = () => {
    child.kill("SIGTERM");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
  }
}
