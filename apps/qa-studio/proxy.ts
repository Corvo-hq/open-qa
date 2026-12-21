import { allowsExecution } from "./src/execution-request";
import { NextRequest, NextResponse } from "next/server";
import { localConfig } from "./src/local-config";
import { cookieName, exchangeNonce, trustedRequest, verifyCookie } from "./src/security.mjs";
import { legacyRedirect, safeNext, studioUrl } from "./src/urls";
import { pageNotAvailableHtml, signedOutHtml } from "./src/recovery-page";

const bootstrap = `<!doctype html><html lang="en"><head><meta name="referrer" content="no-referrer"><title>Open Studio</title></head><body><p id="status">Opening Studio…</p><script>
const nonce=location.hash.slice(1);history.replaceState(null,'','/session');
fetch('/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({nonce})}).then(r=>{if(!r.ok)throw Error();return r.json()}).then(r=>location.replace(r.next)).catch(()=>{document.getElementById('status').textContent='Session unavailable. Open the new URL from the CLI.'});
</script></body></html>`;
function deny(status = 403) {
  return NextResponse.json(
    { error: status === 401 ? "session_expired" : "not_accessible" },
    { status }
  );
}
export async function proxy(request: NextRequest) {
  const config = localConfig();
  const response = await gate(request, config);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set(
    "Content-Security-Policy",
    /^\/api\/projects\/[^/]+\/runs\/[^/]+\/(report|shot)$/.test(request.nextUrl.pathname)
      ? "sandbox; default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      : "frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  return response;
}
async function gate(request: NextRequest, config: ReturnType<typeof localConfig>) {
  if (
    !trustedRequest(
      request.headers.get("host"),
      request.headers.get("origin"),
      request.headers.get("sec-fetch-site"),
      config.port
    )
  )
    return deny();
  const pathname = request.nextUrl.pathname;
  if (pathname === "/_studio/ready") {
    if (request.headers.get("authorization") !== `Bearer ${config.readyToken}`) return deny();
    return NextResponse.json({
      protocol: config.protocol,
      fingerprint: config.fingerprint,
      instanceId: config.instanceId,
    });
  }
  if (pathname === "/session") {
    if (request.method === "GET")
      return new NextResponse(bootstrap, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    if (
      request.method !== "POST" ||
      request.headers.get("origin") !== `http://127.0.0.1:${config.port}` ||
      Number(request.headers.get("content-length") ?? 0) > 1024
    )
      return deny();
    try {
      const reader = request.body?.getReader();
      if (!reader) return deny();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 1024) {
            await reader.cancel();
            return deny();
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const body: unknown = JSON.parse(text);
      if (!body || typeof body !== "object" || !("nonce" in body) || typeof body.nonce !== "string")
        return deny();
      const cookie = exchangeNonce(config, body.nonce);
      if (!cookie) return deny();
      const response = NextResponse.json({ next: studioUrl(config.projectId, "runs") });
      response.cookies.set(cookieName(config), cookie, {
        httpOnly: true,
        sameSite: "strict",
        path: "/",
        maxAge: 8 * 3600,
      });
      return response;
    } catch {
      return deny();
    }
  }
  if (!verifyCookie(config, request.cookies.get(cookieName(config))?.value)) {
    if (request.headers.get("accept")?.toLowerCase().includes("text/html"))
      return new NextResponse(signedOutHtml(request.cookies.get("cv-theme")?.value), {
        status: 401,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    return deny(401);
  }
  if (
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    !(
      config.controlSocket &&
      [
        `/api/projects/${config.projectId}/execution`,
        `/api/projects/${config.projectId}/model-settings`,
      ].includes(pathname) &&
      allowsExecution(request, config.port)
    )
  )
    return deny(405);
  if (
    request.nextUrl.searchParams.has("next") &&
    !safeNext(request.nextUrl.searchParams.get("next")!, config.projectId)
  )
    return deny();
  if (pathname === "/")
    return NextResponse.redirect(
      new URL(
        safeNext(studioUrl(config.projectId, "runs") + request.nextUrl.search, config.projectId) ??
          studioUrl(config.projectId, "runs"),
        `http://127.0.0.1:${config.port}`
      ),
      307
    );
  const legacy = legacyRedirect(pathname + request.nextUrl.search, config.projectId);
  if (legacy) return NextResponse.redirect(new URL(legacy, `http://127.0.0.1:${config.port}`), 308);
  if (pathname.startsWith("/projects/")) {
    const [, , projectId, section, ...rest] = pathname.split("/");
    if (
      projectId !== config.projectId ||
      (rest.length !== 0 &&
        !(
          rest.length === 1 &&
          (((section === "flows" || section === "runs") &&
            /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(rest[0])) ||
            (section === "settings" &&
              ["config", "environment", "runtime", "resources"].includes(rest[0])))
        )) ||
      !["runs", "flows", "settings", "design"].includes(section)
    )
      return request.headers.get("accept")?.toLowerCase().includes("text/html")
        ? new NextResponse(pageNotAvailableHtml(request.cookies.get("cv-theme")?.value), {
            status: 404,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          })
        : deny(404);
  }
  const headers = new Headers(request.headers);
  headers.delete("x-studio-principal");
  headers.delete("x-studio-project");
  return NextResponse.next({ request: { headers } });
}
export const config = { matcher: "/:path*" };
