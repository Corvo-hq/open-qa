import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { replayCacheId, type ReplayCache } from "@corvo/qa-engine";
import { FileReplayCache } from "./adapters/file-replay-cache";

// Bind the adapter to one root/project before exposing it. No caller-supplied scopes.
export function cacheHandler(cache: ReplayCache, token: string) {
  if (token.length < 32) throw new Error("Cache API requires a private bearer token");
  return async (request: Request): Promise<Response> => {
    const supplied = Buffer.from(request.headers.get("authorization") ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return Response.json({ error: "Unauthorized" }, { status: 401, headers });
    // Browser-origin requests cannot mutate a local review session.
    if (request.headers.has("origin"))
      return Response.json({ error: "Origin not allowed" }, { status: 403, headers });
    const path = new URL(request.url).pathname;
    try {
      if (path === "/cache/pending" && request.method === "GET") {
        if (!cache.pending) throw new Error("Review unavailable");
        return Response.json(
          (await cache.pending()).map((entry) => ({ id: replayCacheId(entry), ...entry })),
          { headers }
        );
      }
      const match = /^\/cache\/([^/]+)\/(approve|reject)$/.exec(path);
      if (match && request.method === "POST") {
        const decide = match[2] === "approve" ? cache.approve : cache.reject;
        if (!decide) throw new Error("Review unavailable");
        const entry = await decide.call(cache, decodeURIComponent(match[1]));
        return Response.json({ id: replayCacheId(entry), approval: entry.approval }, { headers });
      }
      return Response.json({ error: "Not found" }, { status: 404, headers });
    } catch {
      // File/DB/parser diagnostics may contain private cache contents.
      return Response.json(
        { error: "Cache review failed; version may be superseded or unavailable" },
        { status: 409, headers }
      );
    }
  };
}

export async function cacheCommand(
  action: "pending" | "approve" | "reject" | "serve",
  options: { root?: string; port?: string; id?: string } = {}
): Promise<number> {
  const cache = new FileReplayCache(resolve(options.root ?? ".qa"));
  try {
    if (action === "pending") {
      console.log(
        JSON.stringify(
          (await cache.pending()).map((entry) => ({ id: replayCacheId(entry), ...entry })),
          null,
          2
        )
      );
    } else if (action === "approve" || action === "reject") {
      const entry =
        action === "approve"
          ? await cache.approve(options.id ?? "")
          : await cache.reject(options.id ?? "");
      console.log(`${action === "approve" ? "Approved" : "Rejected"} ${replayCacheId(entry)}`);
    } else {
      const port = options.port === undefined ? 0 : Number(options.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535)
        throw new Error("Invalid loopback port");
      const token = randomBytes(32).toString("hex");
      const handle = cacheHandler(cache, token);
      const server = createServer(async (req, res) => {
        const address = server.address();
        const origin =
          typeof address === "object" && address ? `http://127.0.0.1:${address.port}` : "";
        if (req.headers.host !== new URL(origin).host) {
          res.writeHead(403).end();
          return;
        }
        try {
          const url = new URL(req.url ?? "/", origin);
          if (url.origin !== origin) {
            res.writeHead(403).end();
            return;
          }
          const response = await handle(
            new Request(url, {
              method: req.method,
              headers: req.headers as Record<string, string>,
            })
          );
          res.writeHead(response.status, Object.fromEntries(response.headers));
          res.end(await response.text());
        } catch {
          res.writeHead(400).end();
        }
      });
      await new Promise<void>((done, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", done);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Cache API unavailable");
      console.log(
        `Cache API: http://127.0.0.1:${address.port}\nAuthorization: Bearer ${token}\nKeep this session token private. Stop with Ctrl-C.`
      );
    }
    return 0;
  } catch {
    console.error("Cache review failed; check the root, ID and latest pending version");
    return 1;
  }
}
