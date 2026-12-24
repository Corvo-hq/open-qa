// Synthetic examples shared by the classifier and Chromium pixel tests.
const plain = "sample readable credential";
const random = "eA4gTz91kOuVJq73BfmDs8pL";
type Source =
  | "storage"
  | "cookie"
  | "configured"
  | "httpOnly"
  | "shadowStorage"
  | "shadowEntries"
  | "departed"
  | "blocked"
  | "sandbox"
  | "dataFrame"
  | "fallback"
  | "storageFailure"
  | "childOrigin"
  | "failed";
function row(
  label: string,
  name: string,
  value: string,
  shown: string,
  mask: boolean,
  source: Source = "storage",
  verified = true
) {
  return { label, name, value, shown, mask, source, verified };
}
// These rows were fully masked before the scope was narrowed in review 9.
function nowVisible(
  label: string,
  name: string,
  value: string,
  shown: string,
  source: Source = "storage"
) {
  return { ...row(label, name, value, shown, false, source), previousMask: true };
}

export const ordinaryVisualCases = [
  { name: "username", original: "alice_chen_1990_designer", changed: "carol_chen_1990_designer" },
  { name: "category", original: "wireless-keyboard-bundle", changed: "wireless-trackpad-bundle" },
  {
    name: "tracking",
    original: "92055901755477000000000013",
    changed: "92055901755477000000000087",
  },
  { name: "sku", original: "KB-K380-GRAPHITE-NORDIC1", changed: "KB-K480-GRAPHITE-NORDIC2" },
  { name: "orderId", original: "65a1f2c3d4e5f6a7b8c9d0e1", changed: "76a1f2c3d4e5f6a7b8c9d0f2" },
];
const json = JSON.stringify;
export const storageRuleCases = [
  row("configured", "", "abc", "abc", true, "configured"),
  row("JSON string token", "token", json(plain), plain, true),
  nowVisible("JSON string random", "cache", json(random), random),
  nowVisible("quoted cookie", "id", json("quoted fixture value"), "quoted fixture value", "cookie"),
  nowVisible(
    "single quoted cookie",
    "id",
    "'another quoted value'",
    "another quoted value",
    "cookie"
  ),
  row(
    "parent authToken",
    "authToken",
    json({ value: "nested fixture value", expires: 123 }),
    "nested fixture value",
    true
  ),
  nowVisible("HttpOnly cookie", "id", "http-only-fixture", "http-only-fixture", "httpOnly"),
  nowVisible(
    "URL encoded cookie",
    "id",
    "fake%2Bcookie%2Fcredential",
    "fake+cookie/credential",
    "cookie"
  ),
  row(
    "credential-named HttpOnly cookie",
    "sid",
    "private fixture sid",
    "private fixture sid",
    true,
    "httpOnly"
  ),
  row(
    "encoded credential-named cookie",
    "accessToken",
    "fake%2Bcookie%2Fcredential",
    "fake+cookie/credential",
    true,
    "cookie"
  ),
  ...ordinaryVisualCases.map(({ name, original }) => row(name, name, original, original, false)),
  row("malformed URL encoding", "token", "fake%broken", "fake%broken", true),
  ...[
    "pwd",
    "passphrase",
    "passcode",
    "otp",
    "sid",
    "bearer",
    "oauth",
    "seedPhrase",
    "apiKeys",
    "access_token",
    "ACCESS_TOKEN",
    "sessionId",
    "session_id",
    "SESSIONID",
    "password",
    "secret",
    "privateKey",
    "accessKey",
    "credential",
    "jwt",
    "auth",
  ].map((name) => row(name, name, "fixture " + name, "fixture " + name, true)),
  row(
    "paired name/value",
    "fields",
    json([{ name: "password", value: "paired fixture text" }]),
    "paired fixture text",
    true
  ),
  row("session scalar", "session", "readable scalar session", "readable scalar session", true),
  row("session child", "session", json({ user: "Conference Guest" }), "Conference Guest", false),
  row("sessions array", "sessions", json(["Conference keynote"]), "Conference keynote", false),
  row(
    "nested JSON",
    "cache",
    json({ auth: json({ data: ["nested inner value"] }) }),
    "nested inner value",
    true
  ),
  ...["ya29.", "v4.local.", "123456789:"].map((prefix) =>
    row(prefix, "id", prefix + random, prefix + random, true)
  ),
  row("JWT", "data", "eyJmb28iOjF9.YmFy.c2ln", "eyJmb28iOjF9.YmFy.c2ln", true),
  row("Bearer JWT", "data", "Bearer eyJmb28iOjJ9.YmFy.c2ln", "Bearer eyJmb28iOjJ9.YmFy.c2ln", true),
  nowVisible("long random", "data", random, random),
  nowVisible("24 base64url without digits", "data", "Z".repeat(24), "Z".repeat(24)),
  row("unknown token prefix", "data", "other." + random, "other." + random, false),
  row(
    "encoded URL in credential field",
    "token",
    encodeURIComponent("https://example.test/public"),
    "https://example.test/public",
    false
  ),
  row("cookie path", "id", "/public/page", "/public/page", false, "cookie"),
  nowVisible(
    "opaque hex",
    "data",
    "2c4d81a399cae632e99da38b3c6701bf",
    "2c4d81a399cae632e99da38b3c6701bf"
  ),
  nowVisible(
    "mixed case and digits despite repetitive prefix",
    "data",
    "x".repeat(60) + "Ab3Cd4Ef5Gh6",
    "x".repeat(60) + "Ab3Cd4Ef5Gh6"
  ),
  row("short high entropy identifier", "data", random.slice(0, 23), random.slice(0, 23), false),
  row("short browser flag", "token", "enabled", "enabled", false),
  row(
    "paired session container",
    "fields",
    json({ name: "session", value: { user: "Guest speaker" } }),
    "Guest speaker",
    false
  ),
  row("numeric credential leaf", "authToken", json({ value: 47382019 }), "47382019", true),
  ...["Wireless keyboard", "NT$3,030.00"].flatMap((shown) => [
    row(
      "localStorage cart " + shown,
      "cart",
      json({ product: "Wireless keyboard", total: "NT$3,030.00" }),
      shown,
      false
    ),
    row(
      "JSON cookie cart " + shown,
      "cart",
      encodeURIComponent(
        json({ product: "Wireless keyboard", total: "NT$3,030.00", token: "cart cookie token" })
      ),
      shown,
      false,
      "cookie"
    ),
  ]),
  row(
    "JSON cookie token",
    "cart",
    encodeURIComponent(json({ token: "cart cookie token" })),
    "cart cookie token",
    true,
    "cookie"
  ),
  ...["queryKey", "activeKey", "sortKey", "key"].map((name) =>
    row(name, name, json(["products"]), "products", false)
  ),
  ...[
    "ORDER-2026-12345678901234567890",
    "12345678-1234-4abc-9def-1234567890ab",
    "quarterly-report-2026-final",
    "ORD-372",
    "https://shop.example.com/products/wireless-keyboard",
    "https://example.com/account/orders",
    "/images/products/keyboard-black.png",
    "localhost:3000/dashboard/settings",
    "data:image/png;base64," + random,
  ].map((shown) => row(shown, "data", shown, shown, false)),
  nowVisible("field named key with opaque token", "key", random + "X", random + "X"),
  row(
    "window.localStorage replaced",
    "token",
    "fixture shadow storage",
    "fixture shadow storage",
    true,
    "shadowStorage"
  ),
  row(
    "Object.entries replaced",
    "token",
    "fixture shadow entries",
    "fixture shadow entries",
    true,
    "shadowEntries"
  ),
  row(
    "unobserved departed login",
    "token",
    "fixture departed value",
    "fixture departed value",
    false,
    "departed"
  ),
  row("ordinary readable secret", "note", "readable private note", "readable private note", false),
  ...(["blocked", "sandbox", "dataFrame"] as const).map((source) =>
    row(source + " iframe", "", "", "Public frame label", false, source)
  ),
  row(
    "native reader unavailable",
    "token",
    "fallback credential",
    "fallback credential",
    true,
    "fallback"
  ),
  row("storage read error", "", "", "Public storage label", false, "storageFailure", false),
  row(
    "cross-site frame storage",
    "token",
    "child frame credential",
    "child frame credential",
    true,
    "childOrigin"
  ),
  row("cookie read failure", "", "", "Public failure label", false, "failed", false),
];
