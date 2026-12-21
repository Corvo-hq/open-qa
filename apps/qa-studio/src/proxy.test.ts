import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { createSession, cookieName } from "./security.mjs";

it("gates every route, exchanges the nonce once and strips forged identity", async () => {
  const session = {
    ...createSession("test-project"),
    qaRoot: "/unused",
    controlSocket: "/fixture",
    port: 4312,
    protocol: 1,
    fingerprint: "fixture",
    readyToken: "fixture-ready",
  };
  vi.stubEnv("QA_STUDIO_SESSION", JSON.stringify(session));
  const { proxy } = await import("../proxy");
  const request = (
    route: string,
    init?: { method?: string; body?: string; headers?: Record<string, string> }
  ) =>
    new NextRequest(`http://127.0.0.1:4312${route}`, {
      ...init,
      headers: { host: "127.0.0.1:4312", ...init?.headers },
    });
  try {
    for (const route of [
      "/",
      "/_next/static/a.js",
      "/api/runs",
      "/projects/test-project/settings/environment",
      "/projects/test-project/settings/runtime",
      "/projects/test-project/runs/x/artifacts/y",
    ]) {
      const response = await proxy(request(route));
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const expired = await proxy(
      request("/projects/test-project/runs", {
        headers: { accept: "text/html,application/xhtml+xml;q=0.9" },
      })
    );
    expect(expired.status).toBe(401);
    expect(expired.headers.get("content-type")).toContain("text/html");
    expect(expired.headers.get("referrer-policy")).toBe("no-referrer");
    expect(expired.headers.get("x-content-type-options")).toBe("nosniff");
    expect(expired.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await expired.text();
    expect(html).toContain("Session expired. Open the new URL from the CLI.");
    expect(html).not.toMatch(/<script/i);
    for (const secret of [session.nonce, session.key, session.readyToken])
      expect(html).not.toContain(secret);
    const json = await proxy(request("/", { headers: { accept: "application/json" } }));
    expect(await json.json()).toEqual({ error: "session_expired" });
    const cancel = vi.fn();
    let chunks = 0;
    const body = new ReadableStream({
      pull(controller) {
        chunks++;
        controller.enqueue(new TextEncoder().encode("x".repeat(600)));
      },
      cancel,
    });
    expect(
      (
        await proxy(
          new NextRequest("http://127.0.0.1:4312/session", {
            method: "POST",
            headers: { host: "127.0.0.1:4312", origin: "http://127.0.0.1:4312" },
            body,
            // Node requires duplex for a streaming request body.
            duplex: "half",
          } as ConstructorParameters<typeof NextRequest>[1])
        )
      ).status
    ).toBe(403);
    expect(cancel).toHaveBeenCalled();
    expect(chunks).toBeLessThanOrEqual(4);
    const exchange = () =>
      proxy(
        request("/session", {
          method: "POST",
          headers: { origin: "http://127.0.0.1:4312" },
          body: JSON.stringify({ nonce: session.nonce }),
        })
      );
    const response = await exchange();
    expect(response.status).toBe(200);
    const value = response.cookies.get(cookieName(session))!.value;
    expect((await exchange()).status).toBe(403);
    const headers = {
      cookie: `${cookieName(session)}=${value}`,
      "x-studio-principal": "attacker",
      "x-studio-project": "other",
    };
    expect(
      (
        await proxy(
          request("/api/projects/test-project/model-settings", {
            method: "POST",
            headers: {
              ...headers,
              origin: "http://127.0.0.1:4312",
              "content-type": "application/json",
            },
          })
        )
      ).status
    ).toBe(200);
    const allowed = await proxy(request("/projects/test-project/runs", { headers }));
    expect(allowed.status).toBe(200);
    const report = await proxy(
      request("/api/projects/test-project/runs/run-a/report", { headers })
    );
    expect(report.status).toBe(200);
    expect(report.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    );
    const shot = await proxy(
      request("/api/projects/test-project/runs/run-a/shot?seq=7&side=before", { headers })
    );
    expect(shot.headers.get("content-security-policy")).toBe(
      report.headers.get("content-security-policy")
    );
    expect(allowed.headers.get("content-security-policy")).not.toContain("sandbox");
    for (const route of [
      "/projects/test-project/flows/flow-a",
      "/projects/test-project/runs/run-a",
      "/projects/test-project/settings/config",
      "/projects/test-project/settings/environment",
      "/projects/test-project/settings/runtime",
      "/projects/test-project/settings/resources",
    ]) {
      expect((await proxy(request(route, { headers }))).status).toBe(200);
      expect((await proxy(request(route, { headers, method: "POST" }))).status).toBe(405);
    }
    const forwarded = await proxy(
      new NextRequest("http://evil.example/", { headers: { ...headers, host: "127.0.0.1:4312" } })
    );
    expect(forwarded.headers.get("location")).toBe(
      "http://127.0.0.1:4312/projects/test-project/runs"
    );
    expect(allowed.headers.get("x-middleware-request-x-studio-principal")).toBeNull();
    for (const route of [
      "/projects/test-project/runs/run-a/extra",
      "/projects/test-project/flows/flow-a/extra",
      "/projects/test-project/settings/unknown",
      "/projects/other/runs",
      "/projects/other/settings/environment",
      "/projects/test-project/settings/runtime/extra",
      "/projects/test-project/settings/resources/extra",
    ]) {
      const unavailable = await proxy(
        request(route, {
          headers: { ...headers, accept: "text/html", cookie: `${headers.cookie}; cv-theme=light` },
        })
      );
      expect(unavailable.status).toBe(404);
      expect(unavailable.headers.get("content-type")).toContain("text/html");
      expect(unavailable.headers.get("cache-control")).toBe("no-store");
      expect(unavailable.headers.get("referrer-policy")).toBe("no-referrer");
      expect(unavailable.headers.get("x-content-type-options")).toBe("nosniff");
      expect(unavailable.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'none'"
      );
      const html = await unavailable.text();
      expect(html).toContain("Page not available.");
      expect(html).toContain('data-theme="light"');
      expect(html).not.toMatch(/<script/i);
      for (const secret of [session.nonce, session.key, session.readyToken, session.projectId])
        expect(html).not.toContain(secret);
      const api = await proxy(
        request(route, { headers: { ...headers, accept: "application/json" } })
      );
      expect(api.status).toBe(404);
      expect(await api.json()).toEqual({ error: "not_accessible" });
    }
    expect((await proxy(request("/projects/other/runs", { headers }))).status).toBe(404);
    expect(
      (await proxy(request("/", { headers: { ...headers, host: "evil.example" } }))).status
    ).toBe(403);
    expect(
      (await proxy(request("/", { headers: { ...headers, origin: "http://127.0.0.1:4313" } })))
        .status
    ).toBe(403);
    expect((await proxy(request("/api/runs", { method: "POST", headers }))).status).toBe(405);
  } finally {
    vi.unstubAllEnvs();
  }
});
