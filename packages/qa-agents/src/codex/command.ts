import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export function codexCommand(): string {
  const platforms: Record<string, [string, string]> = {
    "linux-x64": ["@openai/codex-linux-x64", "x86_64-unknown-linux-musl"],
    "linux-arm64": ["@openai/codex-linux-arm64", "aarch64-unknown-linux-musl"],
    "darwin-x64": ["@openai/codex-darwin-x64", "x86_64-apple-darwin"],
    "darwin-arm64": ["@openai/codex-darwin-arm64", "aarch64-apple-darwin"],
  };
  const platform = platforms[`${process.platform}-${process.arch}`];
  if (!platform) throw new Error("Codex QA requires a supported POSIX platform");
  const requireSdk = createRequire(import.meta.resolve("@openai/codex-sdk"));
  const cli = requireSdk.resolve("@openai/codex/package.json");
  const bundle = createRequire(cli).resolve(`${platform[0]}/package.json`);
  return join(dirname(bundle), "vendor", platform[1], "bin", "codex");
}
