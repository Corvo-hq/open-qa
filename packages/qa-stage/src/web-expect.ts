import { z } from "zod";
import type { Page } from "playwright";
import { webEvidenceConditionSchema, type ExpectResult } from "@corvo/qa-engine/protocol";
import type { StageDrivers } from "./drivers";
import type { PageViews } from "./page-views";
import { accessibilityCheck, visualCheck } from "./web-checks";

const text = z.string().min(1).max(4000);
const timed = { view: text.optional(), within: text.optional() };
const parameters = z.discriminatedUnion("type", [
  ...webEvidenceConditionSchema.options,
  z.strictObject({ type: z.literal("web.url"), ...timed, matches: text }),
  z.strictObject({
    type: z.literal("web.visible"),
    ...timed,
    text: text.optional(),
    role: text.optional(),
    name: text.optional(),
  }),
  z.strictObject({ type: z.literal("web.images_loaded"), ...timed }),
  z.strictObject({
    type: z.literal("web.no_console_errors"),
    ...timed,
    ignore: z.array(text).max(100).optional(),
  }),
]);
export const invalidExpectation = (reason = "Invalid expectation condition"): ExpectResult => ({
  passed: false,
  reason,
  evidence: { invalid: true },
});

export function webExpect(pages: PageViews): StageDrivers["expect"] {
  return async (request, context) => {
    const parsed = parameters.safeParse(request.condition);
    if (!request.view || !parsed.success || (parsed.data.view && parsed.data.view !== request.view))
      return invalidExpectation();
    const condition = parsed.data;
    const entry = pages.entry(request.view, request.actor);
    return pages.run(
      request.view,
      { actor: request.actor, step: request.step, signal: context.signal },
      async (page, operation): Promise<ExpectResult> => {
        pages.rememberState(await entry.context.storageState());
        if (condition.type === "web.visual")
          return visualCheck(pages, entry, condition, request.visual, operation.signal);
        if (condition.type === "web.a11y")
          return accessibilityCheck(pages, entry, condition, operation.signal);
        if (condition.type === "web.trace") {
          const evidence = entry.diagnostics.trace(
            condition.operation,
            condition.outcome,
            condition.scope
          );
          return {
            passed: evidence.matched !== null,
            evidence,
            ...(evidence.matched === null && { reason: "Browser operation not observed" }),
          };
        }
        if (condition.type === "web.network") {
          const evidence = entry.diagnostics.network(
            condition.method,
            condition.path,
            condition.status,
            condition.scope
          );
          return {
            passed: evidence.matched !== null,
            evidence,
            ...(evidence.matched === null && { reason: "Expected network response not observed" }),
          };
        }
        if (condition.type === "web.no_console_errors") {
          const recorded =
            request.step === undefined ? undefined : entry.diagnostics.read(request.step);
          if (!recorded)
            return {
              passed: false,
              reason: "Step diagnostics are unavailable",
              evidence: { invalid: true },
            };
          const failures = recorded.failures.filter(
            (failure) =>
              !(condition.ignore ?? []).some(
                (pattern) => failure.message.includes(pattern) || failure.url?.includes(pattern)
              )
          );
          return {
            passed: failures.length === 0 && !recorded.overflow,
            ...(failures.length || recorded.overflow
              ? { reason: "Console errors or failed requests occurred during the step" }
              : {}),
            evidence: {
              failures: failures.slice(0, 50).map((failure) => ({ ...failure })),
              count: failures.length,
              truncated: recorded.overflow || failures.length > 50,
            },
          };
        }

        if (condition.type === "web.url") {
          const url = new URL(page.url());
          const passed = condition.matches.startsWith("/")
            ? url.pathname.includes(condition.matches)
            : url.href.includes(condition.matches);
          return {
            passed,
            ...(!passed && { reason: "Current URL does not match" }),
            evidence: { url: url.href, matches: condition.matches },
          };
        }
        if (condition.type === "web.visible") {
          if (!condition.text && !(condition.role && condition.name)) return invalidExpectation();
          const locator = condition.text
            ? page.getByText(condition.text)
            : page.getByRole(condition.role as Parameters<Page["getByRole"]>[0], {
                name: condition.name,
              });
          const candidates = await locator.all();
          for (const candidate of candidates) {
            if (await candidate.isVisible()) {
              const box = await candidate.boundingBox({ signal: operation.signal });
              const viewport = page.viewportSize();
              if (
                box &&
                viewport &&
                box.x < viewport.width &&
                box.y < viewport.height &&
                box.x + box.width > 0 &&
                box.y + box.height > 0
              )
                return { passed: true, evidence: { visible: true } };
            }
          }
          return {
            passed: false,
            reason: "No matching element is visible in the viewport",
            evidence: { visible: false, matches: candidates.length },
          };
        }
        const images = await page.locator("img").evaluateAll((elements) =>
          elements.map((element) => {
            const image = element as HTMLImageElement;
            const box = image.getBoundingClientRect();
            const offscreen =
              box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth;
            return {
              skipped: image.loading === "lazy" && !image.complete && offscreen,
              src: image.currentSrc || image.src,
              complete: image.complete,
              width: image.naturalWidth,
            };
          })
        );
        const failures = images.filter(
          (image) => !image.skipped && (!image.complete || image.width === 0)
        );
        const recorded = entry.diagnostics.read();
        return {
          passed: failures.length === 0,
          ...(failures.length > 0 && { reason: "Page images have not loaded successfully" }),
          evidence: {
            total: images.length,
            skipped: images.filter((image) => image.skipped).length,
            failed: failures.length,
            truncated: failures.length > 50,
            images: failures.slice(0, 50).map((image) => {
              const failure = recorded?.failures
                .slice()
                .reverse()
                .find((failure) => failure.url === image.src);
              return {
                src: image.src,
                error:
                  failure?.message ??
                  (image.complete ? "Image decode failed" : "Image is still loading"),
              };
            }),
          },
        };
      }
    );
  };
}
