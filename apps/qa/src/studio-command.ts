import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export async function studioCommand(options: {
  root?: string;
  port?: string;
  readyTimeout?: string;
  open?: boolean;
  allowRun?: boolean;
}): Promise<number> {
  const args: string[] = [];
  for (const [key, value] of [
    ["--root", options.root],
    ["--port", options.port],
    ["--ready-timeout", options.readyTimeout],
  ])
    if (value) args.push(key!, value);
  if (options.open === false) args.push("--no-open");
  let control: Awaited<ReturnType<typeof import("./studio-control.ts").listenStudio>> | undefined;
  if (options.allowRun) {
    const { tsImport } = await import("tsx/esm/api");
    const { listenStudio } = (await tsImport(
      "./studio-control.ts",
      import.meta.url
    )) as typeof import("./studio-control.ts");
    control = await listenStudio(options.root ?? ".qa");
    args.push("--control-socket", control.path);
  }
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
    await control?.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.off("SIGHUP", stop);
  }
}
