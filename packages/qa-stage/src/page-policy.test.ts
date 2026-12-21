import { expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright";
import { httpExpect } from "./http-expect";
import {
  assertPageUrl,
  installPagePolicy,
  installRedirectPolicy,
  pageConfigSchema,
} from "./page-policy";

it("matches exact hosts and dot-bounded subdomains, requiring an explicit allow list", () => {
  const config = pageConfigSchema.parse({
    target: "staging",
    targetOrigin: "https://app.example.test",
    allowedHosts: ["localhost", "*.example.test"],
  });
  for (const url of ["https://localhost/", "https://a.example.test", "https://a.b.example.test"])
    expect(() => assertPageUrl(url, config)).not.toThrow();
  for (const url of [
    "https://example.test",
    "http://a.example.test",
    "https://a.example.test:8443",
    "https://localhost:3333",
    "https://badexample.test",
    "https://a.example.test.evil",
    "https://user:pass@a.example.test",
    "file:///a.example.test",
  ])
    expect(() => assertPageUrl(url, config)).toThrow();
  expect(pageConfigSchema.safeParse({ target: "dev" }).success).toBe(false);
  expect(pageConfigSchema.safeParse({ target: "dev", allowedHosts: ["localhost"] }).success).toBe(
    false
  );
  const local = pageConfigSchema.parse({
    target: "dev",
    targetOrigin: "http://localhost:3000",
    allowedHosts: ["localhost"],
  });
  expect(() => assertPageUrl("http://localhost:3000/x", local)).not.toThrow();
  expect(() => assertPageUrl("http://localhost:3001/x", local)).toThrow();
});

it("binds custom access headers to the exact HTTPS origin and blocks cross-origin redirects", async () => {
  const origin = "https://app.example.test";
  const sibling = "https://reports.example.test";
  const config = pageConfigSchema.parse({
    target: "staging",
    targetOrigin: origin,
    allowedOrigins: [origin, sibling],
    accessHeaders: { origin, headers: { authorization: "Bearer synthetic" } },
  });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: sibling } }));
  const check = httpExpect(config, fetch);
  const context = { signal: new AbortController().signal, emit: vi.fn() };
  const request = (url: string) => ({
    actor: "alice",
    condition: { type: "http.status", url, equals: 204 },
  });
  await expect(check(request(origin), context)).resolves.toMatchObject({ passed: true });
  await expect(check(request(sibling), context)).resolves.toMatchObject({ passed: true });
  await expect(check(request(origin), context)).resolves.toMatchObject({ passed: false });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get("authorization")).toBe(
    "Bearer synthetic"
  );
  expect(new Headers(fetch.mock.calls[1][1]?.headers).get("authorization")).toBeNull();
  expect(
    pageConfigSchema.safeParse({
      ...config,
      accessHeaders: { ...config.accessHeaders, origin: sibling },
    }).success
  ).toBe(false);
});
it("injects Access headers only into the target origin and blocks credential redirects", async () => {
  const config = pageConfigSchema.parse({
    target: "staging",
    targetOrigin: "https://app.example.test",
    allowedHosts: ["*.example.test"],
    access: {
      origin: "https://staging.example.test",
      clientId: "fake-id",
      clientSecret: "fake-secret",
    },
  });
  let handler!: Parameters<BrowserContext["route"]>[1];
  const context = {
    route: async (_pattern: string, callback: typeof handler) => {
      handler = callback;
    },
    routeWebSocket: async () => {},
  } as unknown as BrowserContext;
  const page = {} as Page;
  await installPagePolicy(context, config, page);
  for (const [url, expected] of [
    ["https://staging.example.test/a", "fake-secret"],
    ["https://cdn.example.test/a", undefined],
  ] as const) {
    const proceed = vi.fn();
    const request = {
      url: () => url,
      headers: () => ({ "cf-access-client-secret": "injected" }),
      isNavigationRequest: () => false,
      method: () => "GET",
    };
    await handler(
      { request: () => request, continue: proceed, abort: vi.fn() } as never,
      request as never
    );
    expect(proceed.mock.calls[0][0].headers["cf-access-client-secret"]).toBe(expected);
  }
  let paused!: (event: unknown) => void;
  const send = vi.fn(async (method: string) =>
    method === "Page.getFrameTree" ? { frameTree: { frame: { id: "main" } } } : undefined
  );
  const guardedPage = {
    context: () => ({
      newCDPSession: async () => ({
        on: (_event: string, callback: typeof paused) => {
          paused = callback;
        },
        send,
      }),
    }),
  } as unknown as Page;
  await installRedirectPolicy(guardedPage, config);
  paused({
    requestId: "request",
    request: { url: "https://staging.example.test/a" },
    responseStatusCode: 302,
    responseHeaders: [{ name: "location", value: "https://cdn.example.test/a" }],
  });
  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith("Fetch.failRequest", {
      requestId: "request",
      errorReason: "BlockedByClient",
    })
  );
});
