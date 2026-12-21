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

it("selects cookie and credential-shaped pixel values without retaining cart JSON", () => {
  const jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.signature";
  const opaque = "2c4d81a399cae632e99da38b3c6701bf";
  const state = {
    product: "Wireless keyboard",
    author: "Human readable name",
    keyboard: "Mechanical keyboard",
    total: "NT$3,030.00",
    nested: {
      access_token: "fake token value",
      password: "fake password",
      secret: "fake secret",
      key: "fake key here",
      id: opaque,
      value: jwt,
      opaqueLetters: "sxrlpfdanygjcvqemazotkbywuphqvte",
    },
  };
  expect(
    new Set(
      [
        { name: "cart", value: JSON.stringify(state) },
        { name: "any", value: "cookie%2Btext", cookie: true },
        { name: "token", value: "fake%broken" },
        { name: "token", value: "short" },
      ].flatMap(({ name, value, cookie }) => pixelStateSecrets(name, value, cookie))
    )
  ).toEqual(
    new Set([...Object.values(state.nested), "cookie%2Btext", "cookie+text", "fake%broken"])
  );
});
