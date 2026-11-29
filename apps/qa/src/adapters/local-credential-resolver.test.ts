import { expect, it } from "vitest";
import { credentialResolverContract } from "@corvo/qa-engine/testing";
import { LocalCredentialResolver } from "./local-credential-resolver.ts";

it.each(["claude-code", "codex"])(
  "passes the shared CredentialResolver contract for %s",
  async (runtime) => {
    await credentialResolverContract(new LocalCredentialResolver(), runtime);
  }
);

it("rejects Pi subscription login with an actionable error", async () => {
  const resolver = new LocalCredentialResolver();
  await expect(resolver.resolve({ runtime: "pi", actor: "alice" })).rejects.toThrow(
    "Pi cannot inherit CLI login"
  );
  await expect(
    resolver.resolve({ runtime: "pi", actor: "alice", access: { mode: "inherit-login" } })
  ).rejects.toThrow("Claude Code or Codex");
});

it("preserves explicit env access without sharing mutable secrets", async () => {
  const access = { mode: "env" as const, env: { CONTRACT_TOKEN: "fake-secret" } };
  const result = await new LocalCredentialResolver().resolve({
    runtime: "pi",
    actor: "alice",
    access,
  });
  expect(result).toEqual(access);
  if (result.mode === "env") result.env.CONTRACT_TOKEN = "changed";
  expect(access.env.CONTRACT_TOKEN).toBe("fake-secret");
});

it("rejects Pi OAuth env credentials and explicit independent subscription access", async () => {
  const resolver = new LocalCredentialResolver();
  for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"]) {
    await expect(
      resolver.resolve({
        runtime: "pi",
        actor: "alice",
        access: { mode: "env", env: { [name]: "fake-subscription", OPENAI_API_KEY: "fake-key" } },
      })
    ).rejects.toThrow("Pi cannot inherit CLI login");
  }
  await expect(
    resolver.resolve({
      runtime: "pi",
      actor: "alice",
      purpose: "judge",
      access: { mode: "inherit-login" },
    })
  ).rejects.toThrow("Pi cannot inherit CLI login");
});

it("preserves the independent team-credential probe sentinel for primary-runtime fallback", async () => {
  expect(
    await new LocalCredentialResolver().resolve({
      runtime: "pi",
      actor: "reviewer",
      purpose: "reviewer",
    })
  ).toEqual({ mode: "inherit-login" });
});
