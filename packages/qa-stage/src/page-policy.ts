import { z } from "zod";
import type { BrowserContext, Page } from "playwright";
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
const restoring = new WeakMap<Page, Promise<void>>();
export const restoredNavigation = (page: Page) => restoring.get(page);
const denied = new WeakMap<Page, number>();
export const deniedNavigations = (page: Page) => denied.get(page) ?? 0;

const pendingDenials = new WeakSet<Page>();
const observations = new WeakMap<Page, AbortController>();
export function navigationSignal(page: Page) {
  let controller = observations.get(page);
  if (!controller) observations.set(page, (controller = new AbortController()));
  return controller.signal;
}
function denyNavigation(page: Page) {
  denied.set(page, deniedNavigations(page) + 1);
  pendingDenials.add(page);
  observations.get(page)?.abort();
  observations.delete(page);
}
export async function checkNavigation(page: Page) {
  await restoredNavigation(page);
  if (pendingDenials.delete(page)) {
    throw new StageError(403, "url_forbidden", "Navigation was blocked by the QA target policy");
  }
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
        const previous = page.url();
        if (/^https?:/.test(previous) && !restoring.has(page)) {
          // Supersede the paused navigation before aborting it so Chromium never
          // commits its error document. The replacement GET uses the same policy.
          const restore = page.goto(previous, { waitUntil: "domcontentloaded" }).then(() => {});
          restoring.set(page, restore);
          try {
            await restore;
          } catch {
            /* Closing the view also cancels the navigation. */
          } finally {
            restoring.delete(page);
          }
        }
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
