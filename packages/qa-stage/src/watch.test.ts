import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import type { Principal } from "./auth";
import { registerWatch } from "./watch";

it("serves only an empty shell publicly and isolates read-only screen auth", async () => {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  const frames = vi.fn(async () => [{ view: "alice.web", png: "fake-png" }]);
  const token = "a".repeat(64);
  registerWatch(app, token, frames);
  app.all("*", (c) => c.json({ error: "Control requires its own token" }, 401));
  const shell = await app.request("/watch");
  expect(shell.status).toBe(200);
  expect(shell.headers.get("referrer-policy")).toBe("no-referrer");
  const html = await shell.text();
  expect(html).not.toContain(token);
  expect(html).not.toContain("fake-png");
  for (const supplied of [undefined, "actor-token", "conductor-token", "a".repeat(63)]) {
    expect(
      (
        await app.request("/watch/frames", {
          headers: supplied ? { Authorization: `Bearer ${supplied}` } : {},
        })
      ).status
    ).toBe(401);
  }
  const response = await app.request("/watch/frames", {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual([{ view: "alice.web", png: "fake-png" }]);
  for (const path of ["/mcp", "/tools/execute", "/views"])
    expect(
      (await app.request(path, { method: "POST", headers: { Authorization: `Bearer ${token}` } }))
        .status
    ).toBe(401);
  expect(frames).toHaveBeenCalledOnce();
});
it("bounds concurrent screenshot requests and returns safe driver errors", async () => {
  const app = new Hono<{ Variables: { principal: Principal } }>();
  let reject!: (error: Error) => void;
  registerWatch(
    app,
    "token",
    () =>
      new Promise((_, fail) => {
        reject = fail;
      })
  );
  const headers = { Authorization: "Bearer token" };
  const first = app.request("/watch/frames", { headers });
  await vi.waitFor(() => expect(reject).toBeTypeOf("function"));
  expect((await app.request("/watch/frames", { headers })).status).toBe(429);
  reject(new Error("private-driver-data"));
  const response = await first;
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("private-driver-data");
});
