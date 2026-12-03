import { z } from "zod";
import type { StageDrivers } from "./drivers";
import { assertPageUrl, credentialHeaders, credentialOrigin, type PageConfig } from "./page-policy";
import { invalidExpectation } from "./web-expect";
import type { Fetcher } from "./system-common";

const conditionSchema = z.strictObject({
  type: z.literal("http.status"),
  view: z.string().optional(),
  within: z.string().optional(),
  url: z
    .url()
    .refine(
      (value) => URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol)
    ),
  equals: z.number().int().min(100).max(599),
});
export function httpExpect(config: PageConfig, fetcher: Fetcher = fetch): StageDrivers["expect"] {
  return async (request, context) => {
    const parsed = conditionSchema.safeParse(request.condition);
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.path[0] === "url"))
        return invalidExpectation(
          "Invalid http.status condition: url must be an absolute HTTP(S) URL"
        );
      return invalidExpectation(
        "Invalid http.status condition: check type, view, within, url and equals"
      );
    }
    if (parsed.data.view && parsed.data.view !== request.view)
      return invalidExpectation("Invalid http.status condition: view must match the request view");
    const condition = parsed.data;
    let url = condition.url;
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(config.timeoutMs)]);
    try {
      for (let redirects = 0; redirects <= 5; redirects++) {
        assertPageUrl(url, config);
        const headers = new Headers();
        const origin = credentialOrigin(config);
        if (origin && new URL(url).origin === origin)
          for (const [name, value] of Object.entries(credentialHeaders(config)))
            if (value) headers.set(name, value);
        const response = await fetcher(url, { method: "GET", redirect: "manual", signal, headers });
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (location && [301, 302, 303, 307, 308].includes(response.status)) {
          const next = new URL(location, url);
          if (origin && new URL(url).origin === origin && next.origin !== origin)
            throw new Error("Cross-origin redirect is blocked");
          url = next.href;
          continue;
        }
        const passed = response.status === condition.equals;
        return {
          passed,
          ...(!passed && { reason: "HTTP status does not equal the expected value" }),
          evidence: { url, expected: condition.equals, actual: response.status },
        };
      }
      return { passed: false, reason: "HTTP redirect limit exceeded", evidence: {} };
    } catch {
      context.signal.throwIfAborted();
      return {
        passed: false,
        reason: "HTTP request failed or was blocked by the origin policy",
        evidence: { url },
      };
    }
  };
}
