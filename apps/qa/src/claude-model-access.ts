export function claudeModelCredentials(modelAccess: "login" | "env", injected = false) {
  const modelCredentials =
    modelAccess === "env"
      ? {
          mode: "env" as const,
          env: Object.fromEntries(
            ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"].flatMap((key) =>
              process.env[key] ? [[key, process.env[key]!]] : []
            )
          ),
        }
      : undefined;
  if (
    modelCredentials &&
    !injected &&
    !modelCredentials.env.ANTHROPIC_API_KEY &&
    !modelCredentials.env.ANTHROPIC_AUTH_TOKEN
  )
    throw new Error(
      "--model-access env requires ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN; host subscription tokens are not forwarded"
    );
  return modelCredentials;
}
