import { timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";
import type { Principal } from "./auth";

/** Read-only capability, separate from conductor/actor tokens; never grants MCP/control access. */
export function registerWatch(
  app: Hono<{ Variables: { principal: Principal } }>,
  token: string | undefined,
  frames: (signal: AbortSignal) => Promise<{ view: string; png: string }[]>
) {
  if (!token) return;
  app.get("/watch", (c) => {
    c.header("cache-control", "no-store");
    c.header("referrer-policy", "no-referrer");
    c.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    return c.text("Use qa watch to open an authenticated local screen session.");
  });
  let active = false;
  app.get("/watch/frames", async (c) => {
    c.header("cache-control", "no-store");
    const supplied = c.req.header("authorization") ?? "";
    const expected = `Bearer ${token}`;
    if (
      Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
    )
      return c.json({ error: "Unauthorized" }, 401);
    if (active) return c.json({ error: "Screen busy" }, 429);
    active = true;
    try {
      return c.json(await frames(AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10000)])));
    } catch {
      return c.json({ error: "Screen unavailable" }, 503);
    } finally {
      active = false;
    }
  });
}
