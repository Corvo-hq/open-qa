import { z } from "zod";
import type { BrowserContext, CDPSession, Page } from "playwright";
import { browserIsolationSchema, accessHeadersSchema, idSchema } from "@corvo/qa-engine/protocol";
import { targetSchema, targetAllowsUrl } from "@corvo/qa-engine";
import { StageError } from "./drivers";

const originSchema = z.url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && url.origin === value;
}, "Allowed origins must be exact HTTP(S) origins without a trailing slash");
export const pageConfigSchema = z
  .strictObject({
    exploreSteps: z.number().int().min(1).max(256).optional(),
    target: z.enum(["dev", "staging", "prod"]),
    allowedOrigins: z.array(originSchema).default([]),
    allowedHosts: targetSchema.shape.allow.optional(),
    sensitiveSelectors: targetSchema.shape.sensitiveSelectors,
    targetOrigin: originSchema.optional(),
    access: z
      .strictObject({
        origin: originSchema.refine(
          (value) => value.startsWith("https://"),
          "Access requires HTTPS"
        ),
        clientId: z.string().min(3).max(4096),
        clientSecret: z.string().min(3).max(4096),
      })
      .optional(),
    accessHeaders: accessHeadersSchema.optional(),
    isolation: browserIsolationSchema.optional(),
    browserIdleMs: z.number().int().min(0).max(600000).optional(),
    contextCloseTimeoutMs: z.number().int().positive().max(60000).optional(),
    headed: z.boolean().default(false),
    timeoutMs: z.number().int().min(100).max(60000).default(10000),
    permissions: z.record(idSchema, z.array(idSchema)).default({}),
  })
  .refine(
    (value) =>
      !value.accessHeaders || (!value.access && value.accessHeaders.origin === value.targetOrigin),
    "Credential headers require the exact selected target origin"
  )
  .refine(
    (value) => value.allowedOrigins.length > 0 || !!value.allowedHosts?.length,
    "At least one allowed origin or host is required"
  )
  .refine(
    (value) => !value.allowedHosts?.length || !!value.targetOrigin,
    "Host allow lists require a target origin to constrain protocol and port"
  );
export type PageConfig = z.infer<typeof pageConfigSchema>;

export function assertPageUrl(value: string, config: PageConfig): void {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !(
      config.allowedOrigins.includes(url.origin) ||
      (config.targetOrigin &&
        config.allowedHosts &&
        targetAllowsUrl({ url: config.targetOrigin, allow: config.allowedHosts }, value))
    ) ||
    url.username ||
    url.password
  )
    throw new StageError(403, "url_forbidden", "URL is outside the allowed origins");
}

export function credentialHeaders(config: PageConfig): Record<string, string> {
  return {
    "cf-access-client-id": config.access?.clientId ?? "",
    "cf-access-client-secret": config.access?.clientSecret ?? "",
    ...config.accessHeaders?.headers,
  };
}

export function credentialOrigin(config: PageConfig): string | undefined {
  return config.access?.origin ?? config.accessHeaders?.origin;
}

export function assertWindowOrigin(url: string, origins?: readonly string[]) {
  if (origins && !origins.includes(new URL(url).origin))
    throw new StageError(403, "url_forbidden", "URL is outside the managed window origins");
}

// Wait for a blocked main-resource navigation to settle before operating on the page.
const sessions = new WeakMap<Page, CDPSession>();
const denied = new WeakMap<Page, number>();
export const deniedNavigations = (page: Page) => denied.get(page) ?? 0;
const notices = new WeakMap<Page, string>();
export function notePopup(page: Page) {
  notices.set(page, "QA blocked an unmanaged popup.");
}
function denyNavigation(page: Page) {
  denied.set(page, deniedNavigations(page) + 1);
  notices.set(
    page,
    "url_forbidden: QA blocked a navigation. The page may be incomplete. Use web_goto to reopen it."
  );
}
export function takeNavigationNotice(page: Page) {
  const notice = notices.get(page);
  notices.delete(page);
  return notice;
}

export async function installPagePolicy(
  context: BrowserContext,
  config: PageConfig,
  page: Page,
  windowOrigins?: readonly string[]
) {
  await context.route("**/*", async (route) => {
    const request = route.request();
    let mainDocument = false;
    try {
      mainDocument = request.isNavigationRequest() && request.frame() === page.mainFrame();
      // A popup's first navigation can precede its page event. Refuse it before
      // any request/redirect escapes the managed page's CDP guard.
      if (request.isNavigationRequest() && request.frame().page() !== page)
        throw new Error("Unmanaged popup navigation");
      assertPageUrl(request.url(), config);
      if (request.isNavigationRequest()) assertWindowOrigin(request.url(), windowOrigins);
      if (config.target === "prod" && !["GET", "HEAD", "OPTIONS"].includes(request.method())) {
        throw new Error("QA read-only target");
      }
      const headers = { ...request.headers() };
      const credentials = credentialHeaders(config);
      for (const header of Object.keys(headers))
        if (Object.hasOwn(credentials, header.toLowerCase())) delete headers[header];
      if (new URL(request.url()).origin === credentialOrigin(config))
        for (const [header, value] of Object.entries(credentials))
          if (value) headers[header] = value;
      await route.continue({ headers });
    } catch {
      if (mainDocument) {
        denyNavigation(page);
        await sessions
          .get(page)
          ?.send("Page.stopLoading")
          .catch(() => {});
        await route.abort("aborted").catch(() => {});
      } else await route.abort("blockedbyclient").catch(() => {});
    }
  });
  await context.routeWebSocket("**/*", (socket) => {
    try {
      const url = new URL(socket.url());
      url.protocol = url.protocol === "wss:" ? "https:" : "http:";
      assertPageUrl(url.href, config);
      if (config.target === "prod") throw new Error("Production sockets are read-only");
      socket.connectToServer();
    } catch {
      socket.close();
    }
  });
}

export const storageStateSchema = z.strictObject({
  cookies: z.array(
    z.strictObject({
      name: z.string(),
      value: z.string(),
      domain: z.string(),
      path: z.string(),
      expires: z.number(),
      httpOnly: z.boolean(),
      secure: z.boolean(),
      sameSite: z.enum(["Strict", "Lax", "None"]),
      partitionKey: z.string().optional(),
    })
  ),
  origins: z.array(
    z.strictObject({
      origin: originSchema,
      localStorage: z.array(z.strictObject({ name: z.string(), value: z.string() })),
    })
  ),
});

export async function installRedirectPolicy(
  page: Page,
  config: PageConfig,
  windowOrigins?: readonly string[]
) {
  const session = await page.context().newCDPSession(page);
  sessions.set(page, session);
  session.on("Page.frameNavigated", ({ frame }) => {
    if (!frame.parentId && !frame.unreachableUrl) notices.delete(page);
  });
  await session.send("Page.enable");
  const { frameTree } = await session.send("Page.getFrameTree");
  // Playwright's routes only see the first URL of a redirect chain. Chromium's
  // response interception sees every hop before the next request is sent.
  session.on("Fetch.requestPaused", (event) => {
    void (async () => {
      try {
        assertPageUrl(event.request.url, config);
        if (event.resourceType === "Document") assertWindowOrigin(event.request.url, windowOrigins);
        const location = event.responseHeaders?.find(
          (header) => header.name.toLowerCase() === "location"
        )?.value;
        if (
          event.responseStatusCode &&
          event.responseStatusCode >= 300 &&
          event.responseStatusCode < 400 &&
          location
        ) {
          const destination = new URL(location, event.request.url);
          assertPageUrl(destination.href, config);
          if (event.resourceType === "Document")
            assertWindowOrigin(destination.href, windowOrigins);
          // Route headers persist across redirects. Never forward service tokens
          // from the credential origin to another (even allowlisted) origin.
          if (
            new URL(event.request.url).origin === credentialOrigin(config) &&
            destination.origin !== credentialOrigin(config)
          )
            throw new Error("Access credentials cannot follow cross-origin redirects");
        }
        await session.send("Fetch.continueResponse", { requestId: event.requestId });
      } catch {
        if (
          event.frameId === frameTree.frame.id &&
          event.resourceType === "Document" &&
          event.responseStatusCode
        ) {
          denyNavigation(page);
          await session
            .send("Fetch.failRequest", { requestId: event.requestId, errorReason: "Aborted" })
            .catch(() => {});
          return;
        }
        await session
          .send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" })
          .catch(() => {});
      }
    })();
  });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Response" }] });
}
