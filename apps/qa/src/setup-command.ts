import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { loadConsumerRegistry } from "./hooks/consumer";
import type { HookRegistry } from "./hooks/registry";
import { hasCode } from "./adapters/local-files";
import { parseResourcePools } from "./adapters/resource-pools";
import { localCommand, playwrightCli, type LocalCommand } from "./local-command";

export async function setupCommand(
  options: { root?: string; envFile?: string; registry?: HookRegistry },
  command: LocalCommand = localCommand,
  output = console.log
): Promise<number> {
  const root = resolve(options.root ?? ".qa");
  await mkdir(root, { recursive: true });
  const file = join(root, ".env.local");
  let content =
    "# Local QA credentials. Never commit this file.\nQA_RESOURCES='{}'\nQA_RESOURCE_POOLS='{}'\n# QA_CF_ACCESS_CLIENT_ID=\n# QA_CF_ACCESS_CLIENT_SECRET=\n# QA_GMAIL_CLIENT_ID=\n# QA_GMAIL_CLIENT_SECRET=\n# QA_GMAIL_REFRESH_TOKEN=\n";
  if (options.envFile) {
    const source = await readFile(resolve(options.envFile), "utf8");
    const env = parseEnv(source);
    const registry = options.registry ?? (await loadConsumerRegistry(root, { env }));
    const values = {
      ...Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("QA_"))),
      QA_RESOURCES: env.QA_RESOURCES ?? "{}",
      QA_RESOURCE_POOLS: env.QA_RESOURCE_POOLS ?? "{}",
      ...registry.services.setup?.(env),
    };
    parseResourcePools(values.QA_RESOURCE_POOLS);
    content =
      Object.entries(values)
        .map(([key, value]) => {
          if (value.includes("'") || /[\r\n]/.test(value))
            throw new Error(
              `Unsupported multiline or quoted value in ${key}; configure .env.local manually`
            );
          return `${key}='${value}'`;
        })
        .join("\n") + "\n";
  }
  try {
    await writeFile(file, content, { flag: "wx", mode: 0o600 });
    output(`Created ${file} (0600)`);
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    output(`Kept existing ${file}`);
  }
  output("Installing Playwright Chromium...");
  try {
    await command(process.execPath, [playwrightCli(), "install", "chromium"], 600_000);
  } catch {
    throw new Error(
      "Chromium installation failed. Run the installed Playwright CLI with install chromium; install OS dependencies if requested."
    );
  }
  output("Setup complete. Configure config.yaml targets and run open-qa doctor.");
  return 0;
}
