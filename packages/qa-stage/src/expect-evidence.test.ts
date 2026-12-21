import { randomBytes, randomUUID } from "node:crypto";
import { PageViews } from "./page-views";
import { pageConfigSchema } from "./page-policy";
import { storageRuleCases } from "./storage-rule-cases";
import { pixelStateSecrets } from "./pixel-state-secrets";
import { expect, it } from "vitest";
import { browserStateSecrets, redactExpectEvidence } from "./expect-evidence";

it("redacts nested values and keys, encoded secrets, URL credentials and credential labels", () => {
  const secret = "private value/with symbols";
  const safe = redactExpectEvidence(
    {
      [secret]: [secret, encodeURIComponent(secret)],
      token: "unknown-value",
      cookies: [{ value: "unknown-cookie" }],
      message: "Request https://user:password@example.test/image?q=private#private failed",
      json: '{"storageState":{"cookies":"unknown-state"}}',
      header: "Authorization: Bearer unknown-bearer",
      ref: "{{secrets.account}}",
    },
    [secret]
  );
  expect(JSON.stringify(safe)).not.toMatch(/private|unknown-|password|user:/);
  expect(safe).toMatchObject({ message: "Request https://example.test/image failed" });
});

it("ignores short browser flags but extracts nested JSON session strings", () => {
  for (const value of ["1", "true", "en", "0", "e"]) expect(browserStateSecrets(value)).toEqual([]);
  const state = JSON.stringify({
    session: { access_token: "nested-private-token", user: { enabled: true, language: "en" } },
  });
  const secrets = browserStateSecrets(state);
  expect(secrets).toContain("nested-private-token");
  expect(redactExpectEvidence({ message: "nested-private-token" }, secrets)).toEqual({
    message: "***",
  });
});

it("redacts overlapping and JSON-escaped state values, including lone surrogates", () => {
  const value = "private\nvalue\ud800";
  expect(
    redactExpectEvidence(
      [value, JSON.stringify(value), "prefix-private-token"],
      [value, "private", "prefix-private-token"]
    )
  ).toEqual(["***", '"***"', "***"]);
});

it("redacts a known JWT after encoded delimiters and word characters", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlIn0.Zml4dHVyZQ";
  expect(
    redactExpectEvidence([`%22${jwt}%22`, `sid_${jwt}`, `apikey%3D${jwt}`, `1${jwt}`], [jwt], {
      full: true,
    })
  ).toEqual(["%22***%22", "sid_***", "apikey%3D***", "1***"]);
});

it("preserves full condition arrays, text and safe URL queries while masking credentials", () => {
  const condition = {
    type: "web.no_console_errors",
    ignore: Array.from({ length: 100 }, (_, i) => `ignore-${i}`),
    text: "x".repeat(4000),
    matches: "https://example.test/page?tab=1",
    message: "Failed to parse token: Unexpected end of JSON",
  };
  expect(redactExpectEvidence(condition, [], { condition: true })).toEqual({
    ...condition,
    message: "Failed to parse [credentials omitted] end of JSON",
  });
  expect(
    JSON.stringify(
      redactExpectEvidence(
        {
          message:
            "api_key=sk-12345 X-Api-Key: sk-999 jwt=private-jwt sid=private-sid session=private-session credential=private-credential",
        },
        []
      )
    )
  ).not.toMatch(/sk-12345|sk-999|private-/);
});

it.each(
  storageRuleCases.filter((r) => ["storage", "configured", "cookie", "httpOnly"].includes(r.source))
)("applies the $label pixel registration rule", ({ name, value, shown, mask, source }) => {
  const registered = source === "configured" ? [value] : pixelStateSecrets(name, value);
  expect(registered.includes(shown)).toBe(mask);
});

it.each([
  ["24 hex", () => randomBytes(12).toString("hex")],
  ["32 hex", () => randomBytes(16).toString("hex")],
  ["compact UUID", () => randomUUID().replaceAll("-", "")],
  ["24 base64url", () => randomBytes(18).toString("base64url")],
] as const)("registers 20,000 synthetic %s samples only under a credential name", (_, generate) => {
  let missed = 0;
  for (let i = 0; i < 20_000; i++) {
    const value = generate();
    if (
      pixelStateSecrets("id", value).length ||
      !pixelStateSecrets("accessToken", value).includes(value)
    )
      missed++;
  }
  expect(missed).toBe(0);
});

const legacyFields = [
  "password_confirmation",
  "password_digest",
  "secret_key",
  "session_key",
  "PHPSESSID",
  "laravel_session",
  "user_session",
];
const sample = "synthetic regression value";
it.each([
  ...legacyFields.map((key) => ({ kind: "field", key, input: { [key]: sample } })),
  ...["laravel_session", "my_sid", "user_session"].map((key) => ({
    kind: "text",
    key,
    input: `${key}="${sample}"`,
  })),
  ...["token_hash", "session_state", "id_token_hint", "PHPSESSID"].map((key) => ({
    kind: "URL",
    key,
    input: `https://example.test/cart?tab=cart&${key}=synthetic-value`,
  })),
])("preserves main text redaction for $kind $key", ({ kind, key, input }) => {
  const safe = redactExpectEvidence(input, [], { condition: true });
  if (kind === "field") expect(safe).toEqual({ [key]: "***" });
  else if (kind === "text") expect(safe).toBe("[credentials omitted]");
  else {
    expect(safe).toContain("tab=cart");
    expect(safe).not.toContain("synthetic-value");
  }
});

it("keeps pixel-only decoded forms out of text evidence", () => {
  const pages = new PageViews(
    pageConfigSchema.parse({ target: "dev", allowedOrigins: ["https://example.test"] }),
    ".",
    []
  );
  pages.rememberState({
    cookies: [],
    origins: [
      {
        origin: "https://example.test",
        localStorage: [
          { name: "dynamic", value: "private readable note" },
          {
            name: "cart",
            value: JSON.stringify({ item: "Wireless keyboard", count: 1, locale: "en" }),
          },
          { name: "accessToken", value: "fake%2Bcookie%2Fcredential" },
        ],
      },
    ],
  });
  expect(
    pages.redactEvidence(
      "private readable note / Wireless keyboard / fake+cookie/credential / 1 item in en"
    )
  ).toBe("*** / *** / fake+cookie/credential / 1 item in en");
});

it.each([
  ["TokenService: refresh_token: ", "TokenService: [credentials omitted]"],
  ["session_data:\n  password: ", "session_data:\n  [credentials omitted]"],
  ["secretsManager: api_key: ", "secretsManager: [credentials omitted]"],
  ["auth:\n  password: ", "auth:\n  [credentials omitted]"],
])("matches main for nested labels in %j", (prefix, expected) => {
  expect(redactExpectEvidence(prefix + "synthetic-inner-value", [])).toBe(expected);
});
