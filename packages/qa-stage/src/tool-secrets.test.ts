import { expect, it } from "vitest";
import { replaySecretsAllowed } from "@corvo/qa-engine/protocol";
import { createToolSecrets } from "./tool-secrets";

const secrets = createToolSecrets(
  { password: "fake-password", "account.password-1": "fake-account-password" },
  []
);
it.each([
  ["{{secrets.password}}", "fake-password"],
  ["prefix {{secrets.account.password-1}} suffix", "prefix fake-account-password suffix"],
  ["{{secrets.password}} / {{secrets.password}}", "fake-password / fake-password"],
])("resolves and masks the same secret syntax accepted by replay: %s", (value, resolved) => {
  for (const [tool, field] of [
    ["web_fill", "value"],
    ["screen_type", "text"],
    ["telegram_send", "text"],
  ] as const) {
    expect(replaySecretsAllowed({ tool, args: { [field]: value } })).toBe(true);
    expect(secrets.resolve({ [field]: value })).toEqual({ [field]: resolved });
    expect(secrets.redact({ [field]: value })).toEqual({
      [field]: value.replace(/\{\{[^{}]+\}\}/g, "***"),
    });
    expect(secrets.redactText(value)).not.toContain("{{");
  }
});
it.each([
  "{{ secrets.password }}",
  "{{ secrets.password}}",
  "{{SECRETS.password}}",
  "{{Secrets.password}}",
])("rejects replay references that the resolver would leave literal: %s", (value) => {
  expect(secrets.resolve({ value })).toEqual({ value });
  expect(replaySecretsAllowed({ tool: "web_fill", args: { value } })).toBe(false);
});
