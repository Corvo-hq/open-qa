import { randomBytes, timingSafeEqual } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { screenFramesSchema } from "./screen-url";

const shell = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QA stage screen</title><style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{margin:0;padding:24px;background:light-dark(#f5f6f8,#17191d);color:light-dark(#20242c,#e7e9ee)}h1{font-size:24px;margin:0}#status{font-size:14px;opacity:.7}main{display:grid;gap:20px}section{min-width:0;padding:16px;border:1px solid light-dark(#d8dce3,#363b45);border-radius:12px;background:light-dark(white,#20242b)}h2{font-size:16px;margin:0 0 12px}img{display:block;max-width:100%;height:auto}
</style></head><body><h1>QA stage screen</h1><p id="status" role="status">Connecting…</p><main></main><script>
async function refresh(){try{const r=await fetch('/frames',{cache:'no-store'});if(!r.ok)throw Error();const frames=await r.json();document.querySelector('main').replaceChildren(...frames.map(f=>{const box=document.createElement('section');const title=document.createElement('h2');title.textContent=f.view;const img=document.createElement('img');img.src='data:image/png;base64,'+f.png;box.append(title);if(f.masked!==true){const warning=document.createElement('p');warning.textContent='Screenshot masking unverified';box.append(warning)}box.append(img);return box}));document.querySelector('#status').textContent=frames.length?'Live · refreshes every 2 seconds':'Waiting for views';}catch{document.querySelector('#status').textContent='Stage unavailable or screen access expired';}setTimeout(refresh,2000)}
fetch('/session',{method:'POST'}).then(r=>{if(!r.ok)throw Error();refresh()}).catch(()=>{document.querySelector('#status').textContent='Screen session unavailable'});
</script></body></html>`;

export interface ScreenProxy {
  url: string;
  close(): Promise<void>;
}
export async function startScreenProxy(
  frames: (signal: AbortSignal) => Promise<unknown>
): Promise<ScreenProxy> {
  const app = new Hono();
  const controller = new AbortController();
  const cookieName = `qa_watch_${randomBytes(16).toString("hex")}`;
  const session = randomBytes(32).toString("hex");
  let origin = "";
  let active = false;
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; form-action 'none'"
    );
    // Exact Host prevents DNS rebinding. No CORS; only our own page can mint a cookie.
    if (!origin || c.req.header("host") !== new URL(origin).host)
      return c.json({ error: "Forbidden" }, 403);
    await next();
  });
  app.get("/", (c) => c.html(shell));
  app.post("/session", (c) => {
    if (c.req.header("origin") !== origin || c.req.header("sec-fetch-site") !== "same-origin")
      return c.json({ error: "Forbidden" }, 403);
    c.header("Set-Cookie", `${cookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`);
    return c.body(null, 204);
  });
  app.get("/frames", async (c) => {
    const value =
      (c.req.header("cookie") ?? "")
        .split(";")
        .map((s) => s.trim())
        .find((s) => s.startsWith(`${cookieName}=`))
        ?.slice(cookieName.length + 1) ?? "";
    if (
      c.req.header("sec-fetch-site") !== "same-origin" ||
      Buffer.byteLength(value) !== Buffer.byteLength(session) ||
      !timingSafeEqual(Buffer.from(value), Buffer.from(session))
    )
      return c.json({ error: "Unauthorized" }, 401);
    if (active) return c.json({ error: "Screen busy" }, 429);
    active = true;
    try {
      return c.json(
        screenFramesSchema.parse(
          await frames(
            AbortSignal.any([c.req.raw.signal, controller.signal, AbortSignal.timeout(15_000)])
          )
        )
      );
    } catch {
      return c.json({ error: "Screen unavailable or access expired" }, 503);
    } finally {
      active = false;
    }
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Screen proxy failed to start");
  origin = `http://127.0.0.1:${address.port}`;
  let closing: Promise<void> | undefined;
  return {
    url: `${origin}/`,
    close: () =>
      (closing ??= (async () => {
        controller.abort();
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          if ("closeAllConnections" in server) server.closeAllConnections();
        });
      })()),
  };
}
