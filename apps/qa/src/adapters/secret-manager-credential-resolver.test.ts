import { describe, expect, it, vi } from "vitest";
import { SecretRedactor } from "@corvo/qa-engine";
import {
  SecretManagerCredentialResolver,
  type CloudRunIdentity,
} from "./secret-manager-credential-resolver";
import type { CredentialReferences } from "../credential-references";

const ref = "projects/fake-cloud/secrets/qa-user-alice-claude-code/versions/latest";
const link = { userId: "alice", runtime: "claude-code" as const, secretRef: ref, expiresAt: 2000 };
const request = { runtime: "claude-code", actor: "browser" };
function fixture(
  identity: CloudRunIdentity = { trigger: "developer", createdBy: "alice", requestedBy: "alice" }
) {
  const credentials = { get: vi.fn<CredentialReferences["get"]>(async () => link) };
  const secrets = {
    access: vi.fn(async () => JSON.stringify({ kind: "claude", token: "fake-personal-token" })),
  };
  const redactor = new SecretRedactor();
  const resolver = new SecretManagerCredentialResolver({
    identity,
    credentials,
    secrets,
    redactor,
    secretProject: "fake-cloud",
    now: () => 1000,
    team: {
      secretRef: "projects/fake-cloud/secrets/qa-team/versions/latest",
      baseUrl: "https://litellm.example.test",
    },
  });
  return { resolver, credentials, secrets, redactor, identity };
}

describe("cloud credential selection", () => {
  it.each(["judge", "reviewer"] as const)(
    "uses team credentials for independent %s even in personal runs",
    async (purpose) => {
      const f = fixture();
      f.secrets.access.mockResolvedValue("fake-independent-team-key");
      expect(await f.resolver.resolve({ runtime: "pi", actor: purpose, purpose })).toEqual({
        mode: "env",
        env: {
          OPENAI_API_KEY: "fake-independent-team-key",
          OPENAI_BASE_URL: "https://litellm.example.test",
        },
      });
      expect(f.credentials.get).not.toHaveBeenCalled();
      expect(f.redactor.values()).toContain("fake-independent-team-key");
      f.secrets.access.mockRejectedValue(new Error("fake-secret-error"));
      await expect(f.resolver.resolve({ runtime: "pi", actor: purpose, purpose })).rejects.toThrow(
        "Cloud model credential resolution failed"
      );
      expect(f.credentials.get).not.toHaveBeenCalled();
    }
  );
  it.each(["deployment", "schedule", "pr-label"] as const)(
    "uses only the team key for %s",
    async (trigger) => {
      const f = fixture({ trigger, createdBy: "alice" });
      f.secrets.access.mockResolvedValue("fake-team-key");
      expect(await f.resolver.resolve(request)).toEqual({
        mode: "env",
        env: {
          ANTHROPIC_AUTH_TOKEN: "fake-team-key",
          ANTHROPIC_BASE_URL: "https://litellm.example.test",
        },
      });
      expect(f.credentials.get).not.toHaveBeenCalled();
      expect(f.secrets.access).toHaveBeenCalledWith(
        "projects/fake-cloud/secrets/qa-team/versions/latest"
      );
      expect(f.redactor.values()).toContain("fake-team-key");
    }
  );
  it("uses the developer's own token and registers it before returning", async () => {
    const f = fixture();
    expect(await f.resolver.resolve(request)).toEqual({
      mode: "env",
      env: { CLAUDE_CODE_OAUTH_TOKEN: "fake-personal-token" },
    });
    expect(f.credentials.get).toHaveBeenCalledWith("alice", "claude-code");
    expect(f.redactor.values()).toContain("fake-personal-token");
  });
  it("allows explicit team access without a personal link", async () => {
    const f = fixture({
      trigger: "developer",
      createdBy: "alice",
      requestedBy: "alice",
      modelAccess: "team",
    });
    f.secrets.access.mockResolvedValue("fake-team-key");
    await f.resolver.resolve(request);
    expect(f.credentials.get).not.toHaveBeenCalled();
  });
  it("does not fall back to team access when the personal link is missing", async () => {
    const f = fixture();
    f.credentials.get.mockResolvedValue(undefined);
    await expect(f.resolver.resolve(request)).rejects.toThrow("auth connect");
    expect(f.secrets.access).not.toHaveBeenCalled();
  });
  it.each([
    { userId: "bob" },
    { runtime: "pi" },
    { expiresAt: 1000 },
    { expiresAt: 999 },
    { secretRef: "projects/fake-cloud/secrets/qa-user-bob-claude-code/versions/latest" },
    { secretRef: "projects/other-cloud/secrets/qa-user-alice-claude-code/versions/latest" },
  ])("rejects a foreign or expired credential before secret access: %o", async (change) => {
    const f = fixture();
    f.credentials.get.mockResolvedValue({ ...link, ...change } as typeof link);
    await expect(f.resolver.resolve(request)).rejects.toThrow();
    expect(f.secrets.access).not.toHaveBeenCalled();
  });
  it("requires the run creator and authenticated developer to match", async () => {
    const f = fixture({ trigger: "developer", createdBy: "bob", requestedBy: "alice" });
    await expect(f.resolver.resolve(request)).rejects.toThrow("owner");
    expect(f.credentials.get).not.toHaveBeenCalled();
    expect(f.secrets.access).not.toHaveBeenCalled();
  });
  it.each(["codex", "unknown"])("fails closed for unsupported runtime %s", async (runtime) => {
    const f = fixture();
    await expect(f.resolver.resolve({ ...request, runtime })).rejects.toThrow();
    expect(f.secrets.access).not.toHaveBeenCalled();
  });
  it("does not accept caller-supplied env credentials", async () => {
    const f = fixture();
    await expect(
      f.resolver.resolve({ ...request, access: { mode: "env", env: { TOKEN: "fake-override" } } })
    ).rejects.toThrow("overridden");
    expect(f.secrets.access).not.toHaveBeenCalled();
  });
  it.each([
    "secret-sentinel",
    "{}",
    '{"kind":"openai-key","token":"secret-sentinel"}',
    '{"kind":"claude","token":""}',
  ])("rejects malformed/incompatible secret payloads safely", async (payload) => {
    const f = fixture();
    f.secrets.access.mockResolvedValue(payload);
    await expect(f.resolver.resolve(request)).rejects.toThrow("Invalid personal model credential");
    await expect(f.resolver.resolve(request)).rejects.not.toThrow("secret-sentinel");
    expect(f.redactor.values()).toContain(payload);
  });
  it("hides backend error text and does not attach it as a cause", async () => {
    const f = fixture();
    f.secrets.access.mockRejectedValue(new Error("secret-sentinel"));
    const error = await f.resolver.resolve(request).catch((error: unknown) => error);
    expect(String(error)).toBe("Error: Cloud model credential resolution failed");
    expect(error).not.toHaveProperty("cause");
  });
  it("resolves API keys only for compatible runtimes", async () => {
    const f = fixture();
    f.secrets.access.mockResolvedValue(
      JSON.stringify({ kind: "anthropic-key", token: "fake-anthropic-key" })
    );
    expect(await f.resolver.resolve(request)).toEqual({
      mode: "env",
      env: { ANTHROPIC_API_KEY: "fake-anthropic-key" },
    });
    f.credentials.get.mockResolvedValue({
      ...link,
      runtime: "pi",
      secretRef: ref.replace("claude-code", "pi"),
      expiresAt: null,
    });
    f.secrets.access.mockResolvedValue(
      JSON.stringify({ kind: "openai-key", token: "fake-openai-key" })
    );
    expect(await f.resolver.resolve({ ...request, runtime: "pi" })).toEqual({
      mode: "env",
      env: { OPENAI_API_KEY: "fake-openai-key" },
    });
  });
  it("freezes the trusted identity at construction", async () => {
    const f = fixture();
    f.identity.createdBy = "bob";
    await expect(f.resolver.resolve(request)).resolves.toHaveProperty("mode", "env");
  });
  it("forces team access for automation even if personal access was requested", async () => {
    const f = fixture({ trigger: "schedule", createdBy: "alice", modelAccess: "personal" });
    f.secrets.access.mockResolvedValue("fake-team-key");
    expect(await f.resolver.resolve({ ...request, runtime: "pi" })).toEqual({
      mode: "env",
      env: { OPENAI_API_KEY: "fake-team-key", OPENAI_BASE_URL: "https://litellm.example.test" },
    });
    expect(f.credentials.get).not.toHaveBeenCalled();
  });
  it("drafts use team credentials even for a personal interactive request", async () => {
    const f = fixture();
    f.secrets.access.mockResolvedValue("fake-team-key");
    expect(await f.resolver.resolve({ ...request, runtime: "pi", purpose: "draft" })).toEqual({
      mode: "env",
      env: { OPENAI_API_KEY: "fake-team-key", OPENAI_BASE_URL: "https://litellm.example.test" },
    });
    expect(f.credentials.get).not.toHaveBeenCalled();
  });
  it("rechecks links on every resolution so revocation is respected", async () => {
    const f = fixture();
    await f.resolver.resolve(request);
    f.credentials.get.mockResolvedValue(undefined);
    await expect(f.resolver.resolve(request)).rejects.toThrow("auth connect");
    expect(f.secrets.access).toHaveBeenCalledTimes(1);
  });
  it("hides credential lookup failures", async () => {
    const f = fixture();
    f.credentials.get.mockRejectedValue(new Error("secret-sentinel"));
    await expect(f.resolver.resolve(request)).rejects.toThrow(
      "Cloud model credential lookup failed"
    );
    expect(f.secrets.access).not.toHaveBeenCalled();
  });
  it("masks even short secrets and their encoded form using the shared registry", async () => {
    const f = fixture();
    f.secrets.access.mockResolvedValue(JSON.stringify({ kind: "claude", token: "s!" }));
    await f.resolver.resolve(request);
    expect(f.redactor.text("s! s%21")).toBe("[redacted] [redacted]");
  });
});
