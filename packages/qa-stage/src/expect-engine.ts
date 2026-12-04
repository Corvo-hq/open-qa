import { setTimeout as delay } from "node:timers/promises";
import type { Clock } from "@corvo/qa-engine";
import {
  expectResultSchema,
  webEvidenceParameters,
  jsonObjectSchema,
  type ExpectRequest,
  type ExpectResult,
  type JsonObject,
} from "@corvo/qa-engine/protocol";
import type { RedactionOptions } from "./expect-evidence";
import { StageError, type StageDrivers } from "./drivers";
import type { SurfaceAdapter } from "./surface-adapter";
import { systemFailure } from "./system-common";

export class ExpectEngine {
  constructor(
    private readonly options: {
      surfaces: readonly SurfaceAdapter[];
      clock: Clock;
      redact?: (value: JsonObject[string], options?: RedactionOptions) => JsonObject[string];
    }
  ) {}

  readonly expect: StageDrivers["expect"] = async (request, context) => {
    context.signal.throwIfAborted();
    const surface = this.options.surfaces.find(
      (surface) => surface.name === request.condition.type.split(".")[0]
    );
    let result: ExpectResult;
    const within = this.within(request);
    if (within === undefined)
      result = { passed: false, reason: "Invalid expectation duration", evidence: {} };
    else if (!surface?.expect)
      result = { passed: false, reason: "Unsupported expectation type", evidence: {} };
    else {
      if (
        surface.views &&
        !surface.views
          .list()
          .some((view) => view.view === request.view && view.actor === request.actor)
      )
        throw new StageError(403, "view_forbidden", "View is not available to this actor");
      const deadline = this.options.clock.now() + within;
      const expectDeadline =
        within > 0 && surface.retryableExpectError
          ? AbortSignal.timeout(Math.ceil(within))
          : undefined;
      let interval = surface.expectPollIntervalMs ?? 50;
      const maxInterval = Math.max(interval, 500);
      let checked: ExpectResult | undefined;
      let lastError: unknown;
      do {
        context.signal.throwIfAborted();
        try {
          // Browser checks retain their adapter bound; only read adapters consume expectDeadline.
          checked = expectResultSchema.parse(
            await surface.expect(request, { ...context, expectDeadline })
          );
          lastError = undefined;
        } catch (error) {
          context.signal.throwIfAborted();
          if (surface.retryableExpectError?.(error)) {
            // An aborted cooldown/read must preserve the original infrastructure failure.
            if (!expectDeadline?.aborted || lastError === undefined) lastError = error;
            checked = undefined;
          } else {
            if (error instanceof StageError) throw error;
            checked = systemFailure(error) ?? {
              passed: false,
              reason: "Expectation check failed",
              evidence: {},
            };
            lastError = undefined;
          }
        }
        const remaining = deadline - this.options.clock.now();
        if (
          checked?.passed ||
          remaining <= 0 ||
          checked?.evidence.invalid === true ||
          checked?.evidence.terminal === true
        )
          break;
        await delay(Math.min(interval, remaining), undefined, { signal: context.signal });
        interval = Math.min(interval * 2, maxInterval);
      } while (this.options.clock.now() < deadline);
      if (!checked) throw lastError;
      result = checked;
    }
    context.signal.throwIfAborted();
    const redact = this.options.redact ?? ((value: JsonObject[string]) => value);
    const safe = expectResultSchema.parse({
      passed: result.passed,
      evidence: redact(result.evidence, { full: !surface?.views }),
      ...(result.reason !== undefined && { reason: redact(result.reason) }),
    });
    const condition = {
      ...jsonObjectSchema.parse(redact(request.condition, { condition: true })),
      type: [
        ...Object.keys(webEvidenceParameters),
        "web.url",
        "web.visible",
        "web.images_loaded",
        "web.no_console_errors",
        "http.status",
        "telegram.message",
        "telegram.no_message",
        "discord.message",
        "email.received",
        "http.json",
        "db.row",
        "db.count",
        "logs.entry",
        "logs.contains",
        "github.pr",
      ].includes(request.condition.type)
        ? request.condition.type
        : "***",
    };
    context.emit({
      kind: "expect_result",
      by: "conductor",
      actor: request.actor,
      view: request.view,
      ...(request.step !== undefined && { step: request.step }),
      condition,
      result: safe,
    });
    return { ...safe, condition };
  };

  private within(request: ExpectRequest): number | undefined {
    const value = request.condition.within;
    if (value === undefined) return 0;
    if (typeof value !== "string") return undefined;
    const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
    if (!match) return undefined;
    const ms = Number(match[1]) * ({ ms: 1, s: 1000, m: 60000, h: 3600000 }[match[2]!] ?? 0);
    return Number.isFinite(ms) && ms > 0 && ms <= 2147483647 ? ms : undefined;
  }
}
