import type { CredentialRequest, CredentialResolver } from "@corvo/qa-engine";
import { DEFAULT_MODEL_ACCESS, type ModelAccess } from "@corvo/qa-engine/protocol";

export class LocalCredentialResolver implements CredentialResolver {
  async resolve(request: CredentialRequest): Promise<ModelAccess> {
    // An independent-purpose lookup with no access is a team-credential probe.
    // Its inherit-login sentinel selects the caller's primary subscription runtime, not Pi.
    if (request.purpose && !request.access) return { mode: "inherit-login" };
    const access = request.access ?? DEFAULT_MODEL_ACCESS;
    if (
      request.runtime === "pi" &&
      (access.mode === "inherit-login" ||
        access.env.CLAUDE_CODE_OAUTH_TOKEN ||
        access.env.ANTHROPIC_AUTH_TOKEN)
    )
      throw new Error(
        "Pi cannot inherit CLI login. Use Claude Code or Codex for subscription login. Pi requires QA team credentials supplied by the caller."
      );
    return structuredClone(access);
  }
}
