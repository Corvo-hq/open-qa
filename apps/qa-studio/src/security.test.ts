import { describe, expect, it } from "vitest";
import { createSession, exchangeNonce, verifyCookie, trustedRequest } from "./security.mjs";
import { studioUrl, safeNext, legacyRedirect } from "./urls";

describe("instance authorization", () => {
  it("exchanges once and rejects expired and other-instance cookies", () => {
    const a = createSession("project-a"),
      b = createSession("project-b");
    const cookie = exchangeNonce(a, a.nonce, 1000);
    expect(cookie).toBeTruthy();
    expect(exchangeNonce(a, a.nonce, 1000)).toBeNull();
    expect(verifyCookie(a, cookie!, 1001)).toBe(true);
    expect(verifyCookie(b, cookie!, 1001)).toBe(false);
    expect(verifyCookie(a, cookie!, 1000 + 86400000)).toBe(false);
    expect(verifyCookie(a, cookie! + "x", 1001)).toBe(false);
  });
  it("requires the exact host and origin including port", () => {
    expect(trustedRequest("127.0.0.1:4312", undefined, "none", 4312)).toBe(true);
    for (const host of ["localhost:4312", "evil.test:4312", "127.0.0.1:4313"]) {
      expect(trustedRequest(host, undefined, undefined, 4312)).toBe(false);
    }
    expect(trustedRequest("127.0.0.1:4312", "https://evil.test", undefined, 4312)).toBe(false);
    expect(trustedRequest("127.0.0.1:4312", undefined, "cross-site", 4312)).toBe(false);
  });
});
it("preserves stable IDs and integer milliseconds while rejecting unsafe redirects", () => {
  const url = studioUrl("project-a", "runs", "run_42", { t: 1234, step: "step-7", view: "view-a" });
  expect(url).toBe("/projects/project-a/runs/run_42?t=1234&step=step-7&view=view-a");
  expect(safeNext(url, "project-a")).toBe(url);
  const searched = studioUrl("project-a", "runs", undefined, { q: "hello 測試" });
  expect(safeNext(searched, "project-a")).toBe(searched);
  for (const next of [
    "//evil.test",
    "https://evil.test",
    "/projects/project-b/runs",
    "/projects/project-a/../secret",
    "/projects/project-a/runs?t=1.5",
  ])
    expect(safeNext(next, "project-a")).toBeNull();
  expect(legacyRedirect("/runs/run_42?t=1234&view=view-a&token=secret", "project-a")).toBe(
    "/projects/project-a/runs/run_42?t=1234&view=view-a"
  );
  expect(legacyRedirect("/runs/run_42", undefined)).toBeNull();
});

it("retains Runs and catalog filters through scoped and legacy redirects", () => {
  for (const [section, query] of [
    ["runs", "q=sign&flow=Sign+in&target=local&result=passed&date=7d"],
    ["flows", "q=sign&suite=smoke&tag=auth&target=local"],
  ] as const) {
    const canonical = `/projects/project-a/${section}?${query}`;
    for (const result of [
      safeNext(canonical, "project-a"),
      legacyRedirect(`/${section}?${query}&token=discard`, "project-a"),
    ]) {
      expect(result).not.toBeNull();
      const url = new URL(result!, "http://local");
      expect(url.pathname).toBe(`/projects/project-a/${section}`);
      expect(Object.fromEntries(url.searchParams)).toEqual(
        Object.fromEntries(new URLSearchParams(query))
      );
    }
  }
});
