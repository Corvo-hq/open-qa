import { z } from "zod";
import type { SurfaceAdapter } from "./surface-adapter";
import { assertPageUrl, type PageConfig } from "./page-policy";
import { httpExpect } from "./http-expect";
import {
  checked,
  conditionContext,
  equal,
  invalidSystemExpectation,
  readBody,
  parseJsonBody,
  SystemReadError,
  requestSignal,
  systemOutput,
  type Fetcher,
} from "./system-common";

const input = z.strictObject({
  url: z.url(),
  method: z.enum(["GET", "HEAD"]).default("GET"),
  headers: z.record(z.string(), z.string()).optional(),
});
export function httpSurface(config: PageConfig, fetcher: Fetcher = fetch): SurfaceAdapter {
  const read = async (raw: unknown, signal?: AbortSignal) => {
    const args = input.parse(raw);
    let url = args.url;
    const deadline = requestSignal(signal);
    for (let redirects = 0; redirects <= 5; redirects++) {
      try {
        assertPageUrl(url, config);
      } catch {
        throw new SystemReadError("url_forbidden");
      }
      const headers = new Headers(args.headers);
      if (
        headers.has("host") ||
        headers.has("cf-access-client-id") ||
        headers.has("cf-access-client-secret")
      )
        throw new Error("HTTP header is not allowed");
      if (config.access && new URL(url).origin === config.access.origin) {
        headers.set("cf-access-client-id", config.access.clientId);
        headers.set("cf-access-client-secret", config.access.clientSecret);
      }
      const response = await fetcher(url, {
        method: args.method,
        redirect: "manual",
        headers,
        signal: deadline,
      });
      const location = response.headers.get("location");
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const next = new URL(location, url);
        // User headers can carry secrets. Do not forward them to a different origin.
        if (next.origin !== new URL(url).origin)
          throw new Error("Cross-origin HTTP redirect is blocked");
        url = next.href;
        continue;
      }
      return { status: response.status, body: await readBody(response) };
    }
    throw new Error("HTTP redirect limit exceeded");
  };
  return {
    name: "http",
    expectPollIntervalMs: 5000,
    tools: [
      {
        name: "http_request",
        description: "Read an allowlisted HTTP URL using GET or HEAD",
        scope: "actor",
        inputSchema: input,
        execute: async (args, context) => systemOutput(await read(args, context.signal)),
      },
    ],
    expect: async (request, context) => {
      if (request.condition.type === "http.status")
        return httpExpect(config, fetcher)!(request, context);
      const parsed = z
        .strictObject({
          ...conditionContext,
          type: z.literal("http.json"),
          url: z.url(),
          equals: z.json(),
        })
        .safeParse(request.condition);
      if (!parsed.success) return invalidSystemExpectation();
      const data = await read({ url: parsed.data.url }, context.signal);
      return checked(equal(parseJsonBody(data.body), parsed.data.equals), data);
    },
  };
}
