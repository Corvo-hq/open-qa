import { expect, it } from "vitest";
import { hostMatches, targetAllowsUrl } from "./target-policy";

it.each([
  ["EXAMPLE.test", "example.TEST", true],
  ["*.example.test", "A.B.example.TEST", true],
  ["*.example.test", "example.test", false],
  ["*.example.test", "badexample.test", false],
  ["*.example.test", "a.example.test.evil", false],
])("matches %s against %s: %s", (pattern, host, matches) => {
  expect(hostMatches(pattern, host)).toBe(matches);
});
it("pins every allowed hostname to the target protocol and effective port", () => {
  const target = { url: "https://app.example.test", allow: ["*.example.test"] };
  for (const url of ["https://app.example.test:443/x", "https://cdn.example.test/x"])
    expect(targetAllowsUrl(target, url)).toBe(true);
  for (const url of [
    "http://app.example.test",
    "https://app.example.test:8443",
    "http://cdn.example.test",
    "https://cdn.example.test:8443",
    "https://user@cdn.example.test",
    "https://example.test",
    "ftp://cdn.example.test",
  ])
    expect(targetAllowsUrl(target, url)).toBe(false);
  expect(
    targetAllowsUrl({ url: "http://localhost:3000", allow: ["localhost"] }, "http://localhost:3001")
  ).toBe(false);
  expect(
    targetAllowsUrl(
      { url: "http://localhost:3000", allow: ["localhost"] },
      "http://localhost:3000/path"
    )
  ).toBe(true);
});
