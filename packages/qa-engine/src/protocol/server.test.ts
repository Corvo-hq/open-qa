import { describe, expect, it } from "vitest";
import { credentialConnectSchema } from "./server";

const body = (runtime: string, kind: string, token: string) => ({
  runtime,
  kind,
  token,
  expiresAt: null,
});
describe("personal credential input", () => {
  it.each([
    ["claude-code", "claude", `sk-ant-oat01-${"a".repeat(40)}`],
    ["pi", "anthropic-key", `sk-ant-api03-${"a".repeat(40)}`],
    ["pi", "openai-key", `sk-${"a".repeat(40)}`],
    ["pi", "openai-key", `sk-proj-${"a".repeat(40)}`],
    ["pi", "openai-key", `sk-svcacct-${"a".repeat(40)}`],
  ])("accepts %s / %s syntax", (runtime, kind, token) => {
    expect(credentialConnectSchema.safeParse(body(runtime, kind, token)).success).toBe(true);
  });
  it.each([
    ["claude-code", "claude", "a"],
    ["claude-code", "claude", "sk-ant-oat01-short"],
    ["claude-code", "claude", `sk-${"a".repeat(40)}`],
    ["pi", "claude", `sk-ant-oat01-${"a".repeat(40)}`],
    ["claude-code", "anthropic-key", `sk-ant-api03-${"a".repeat(40)}`],
    ["pi", "anthropic-key", `sk-ant-oat01-${"a".repeat(40)}`],
    ["pi", "openai-key", `sk-ant-api03-${"a".repeat(40)}`],
    ["pi", "openai-key", `sk-${"a".repeat(40)}\n`],
    ["pi", "openai-key", `sk-${"a".repeat(65536)}`],
  ])("rejects mismatched, short or malformed %s / %s", (runtime, kind, token) => {
    expect(credentialConnectSchema.safeParse(body(runtime, kind, token)).success).toBe(false);
  });
});
