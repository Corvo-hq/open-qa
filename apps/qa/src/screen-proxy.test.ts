import { chromium } from "playwright";
import { get } from "node:http";
import { expect, it, vi } from "vitest";
import { startScreenProxy } from "./screen-proxy";

it("requires a same-origin browser session, rejects cross-site bootstrap and removes access on close", async () => {
  const frames = vi.fn(async () => [
    { view: "alice.web", png: "fake-png" },
    { view: "bob.web", png: "safe-png", masked: true },
  ]);
  const proxy = await startScreenProxy(frames);
  const url = new URL(proxy.url);
  try {
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.search + url.hash + url.username + url.password).toBe("");
    expect((await fetch(new URL("/frames", url))).status).toBe(401);
    for (const origin of [undefined, "https://evil.test"]) {
      const response = await fetch(new URL("/session", url), {
        method: "POST",
        headers: origin ? { Origin: origin, "Sec-Fetch-Site": "cross-site" } : {},
      });
      expect(response.status).toBe(403);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(url, { headers: { Host: "evil.test" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    expect(status).toBe(403);
    expect(frames).not.toHaveBeenCalled();
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(proxy.url);
      await expect.poll(() => page.locator("h2").first().textContent()).toBe("alice.web");
      expect(await page.locator("section").first().textContent()).toContain(
        "Screenshot masking unverified"
      );
      expect(await page.locator("section").last().textContent()).not.toContain(
        "Screenshot masking unverified"
      );
      expect(await page.evaluate(() => document.cookie)).toBe("");
      const cookies = await context.cookies();
      expect(cookies).toMatchObject([{ httpOnly: true, sameSite: "Strict" }]);
      expect(await page.content()).not.toContain(cookies[0]!.value);
    } finally {
      await browser.close();
    }
  } finally {
    await proxy.close();
  }
  await expect(fetch(proxy.url)).rejects.toThrow();
});

it("does not reuse a local session across two watch proxies", async () => {
  const first = await startScreenProxy(async () => []);
  const secondFrames = vi.fn(async () => []);
  const second = await startScreenProxy(secondFrames);
  try {
    const session = await fetch(new URL("/session", first.url), {
      method: "POST",
      headers: { Origin: new URL(first.url).origin, "Sec-Fetch-Site": "same-origin" },
    });
    const cookie = session.headers.get("set-cookie")!.split(";")[0];
    const response = await fetch(new URL("/frames", second.url), {
      headers: { Cookie: cookie, "Sec-Fetch-Site": "same-origin" },
    });
    expect(response.status).toBe(401);
    expect(secondFrames).not.toHaveBeenCalled();
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});
