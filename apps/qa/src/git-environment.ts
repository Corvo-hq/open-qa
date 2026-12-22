// Keep Git's normal discovery and global configuration. Drop canonical credentials
// and copies of the effective model keys (including project-specific aliases).
export function gitEnvironment(modelKeys: readonly string[] = []) {
  const env = { ...process.env };
  const keys = new Set(modelKeys.filter(Boolean));
  for (const name of [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ]) {
    if (env[name]) keys.add(env[name]!);
    delete env[name];
  }
  for (const [name, value] of Object.entries(env)) if (value && keys.has(value)) delete env[name];
  return env;
}
