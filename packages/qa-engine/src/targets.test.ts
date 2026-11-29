import { expect, it } from "vitest";
import { qaConfigSchema } from "./flow";

it("accepts the agreed named targets including Access and production safety", () => {
  const targets = {
    local: { url: "http://localhost:3000", allow: ["localhost"] },
    staging: {
      url: "https://staging.example.test",
      allow: ["staging.example.test", "*.example.test"],
      access: "cloudflare",
    },
    "pre-deploy": { url: "https://staging.example.test", allow: ["staging.example.test"] },
    prod: { url: "https://example.test", allow: ["example.test"], prodSafeOnly: true },
  };
  expect(qaConfigSchema.parse({ targets })).toEqual({ targets });
});
it.each([
  { url: "not a url", allow: ["localhost"] },
  { allow: ["localhost"] },
  { url: "https://example.test" },
  { url: "https://example.test", allow: [] },
  { url: "https://example.test", allow: ["https://example.test"] },
  { url: "https://example.test", allow: ["*example.test"] },
  { url: "https://example.test", allow: ["example.test"], unknown: true },
  { url: "file:///etc/passwd", allow: ["localhost"] },
  { url: "https://user:secret@example.test", allow: ["example.test"] },
])("rejects malformed target %#", (target) => {
  expect(qaConfigSchema.safeParse({ targets: { local: target } }).success).toBe(false);
});
