import type { ProviderRegistry } from "@corvo/qa-engine";
import { accessHeadersSchema } from "@corvo/qa-engine/protocol";
import { RunSetupError } from "./run-setup-error";

export function resolveAccessBinding(
  providers: ProviderRegistry,
  id: string,
  target: string,
  url: string,
  env: NodeJS.ProcessEnv
) {
  const policy = providers.accessPolicy(providers.resolve("access", id, target));
  const origin = new URL(url).origin;
  if (!origin.startsWith("https://"))
    throw new RunSetupError("configuration", `Access policy ${id} requires an HTTPS target`);
  const credentials: Record<string, string> = Object.create(null);
  for (const key of policy.credentialKeys) {
    const value = env[key];
    if (!value) throw new RunSetupError("configuration", `Access policy ${id} requires ${key}`);
    credentials[key] = value;
  }
  try {
    const headers = Object.fromEntries(
      Object.entries(policy.headers(credentials)).map(([key, value]) => [key.toLowerCase(), value])
    );
    const accessHeaders = accessHeadersSchema.parse({ origin, headers });
    return { accessHeaders, secrets: [...Object.values(credentials), ...Object.values(headers)] };
  } catch {
    throw new RunSetupError("configuration", `Invalid headers from access policy ${id}`);
  }
}
