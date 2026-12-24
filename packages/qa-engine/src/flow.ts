import { gatewayModelSchema, modelSettingsSchema } from "./model-settings";
import { ProviderRegistry, providerIdSchema } from "./providers";
import { judgeConfigSchema } from "./judge";
import { z } from "zod";
import {
  acceptanceListSchema,
  coversSchema,
  flowTraceabilitySchema,
  type AcceptanceCriterion,
  type AcceptanceSnapshot,
} from "./protocol/acceptance";
import type { ProgramContext, ProgramRun } from "./program-flow";
import { projectIdSchema, timeZoneSchema } from "./execution-snapshot";
import {
  browserIsolationSchema,
  webDeviceSchema,
  webEvidenceParameters,
  webPopupSchema,
} from "./protocol/web";
import { quarantinePolicySchema } from "./flow-status";

export const FLOW_SCHEMA_VERSION = 2;
export const MAX_ACTOR_COUNT = 20;

const templateString = z.string().superRefine((value, ctx) => {
  for (let offset = 0; offset < value.length; ) {
    const start = value.indexOf("{{", offset);
    if (start === -1) break;
    let content = start + 2;
    while (value[content] === "{") content++;
    // JSON and ordinary braces are literal text. Only an identifier starts a variable.
    if (!/^\s*[A-Za-z_]/.test(value.slice(content))) {
      offset = content;
      continue;
    }
    const end = value.indexOf("}}", content);
    if (
      content !== start + 2 ||
      end === -1 ||
      value[end + 2] === "}" ||
      !/^\s*(?:run\.marker|(?:lease|vars|secrets)(?:\.[A-Za-z_][\w-]*)+)\s*$/.test(
        value.slice(content, end)
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "invalid {{…}} variable syntax; expected run.marker, lease.*, vars.*, or secrets.*",
      });
      break;
    }
    offset = end + 2;
  }
});
const text = templateString.refine((value) => value.trim().length > 0, "expected nonblank text");
const duration = text.refine(
  (value) => /^(?:\d+(?:\.\d+)?)(?:ms|s|m|h)$/.test(value) && parseFloat(value) > 0,
  "duration must be a positive number followed by ms, s, m, or h"
);
const names = z.array(text).min(1);
const actorRef = z.union([text, names]);
const jsonValue = z.json().superRefine((value, ctx) => {
  function visit(item: z.infer<ReturnType<typeof z.json>>, path: (string | number)[]) {
    if (typeof item === "string") {
      const result = templateString.safeParse(item);
      if (!result.success)
        for (const issue of result.error.issues) ctx.addIssue({ ...issue, path });
    } else if (item !== null && typeof item === "object") {
      for (const [key, child] of Object.entries(item))
        visit(child, [...path, Array.isArray(item) ? Number(key) : key]);
    }
  }
  visit(value, []);
});
const timed = { view: text.optional(), within: duration.optional() };
const message = {
  ...timed,
  from: text.optional(),
  contains: text.optional(),
  reply_to: text.optional(),
  count: z.number().int().positive().optional(),
};
const expectParameters = {
  ...webEvidenceParameters,
  "web.url": z.strictObject({ ...timed, matches: text }),
  "web.visible": z
    .strictObject({ ...timed, text: text.optional(), role: text.optional(), name: text.optional() })
    .refine(
      (value) => !!value.text || !!(value.role && value.name),
      "expected text or both role and name"
    ),
  "web.images_loaded": z.strictObject(timed),
  "web.no_console_errors": z.strictObject({ ...timed, ignore: z.array(text).optional() }),
  "telegram.message": z.strictObject(message),
  "telegram.no_message": z.strictObject({ ...message, for: duration }),
  "discord.message": z.strictObject({
    ...message,
    channel: text.optional(),
    has_button: text.optional(),
    embed_title: text.optional(),
  }),
  "email.received": z.strictObject({
    ...timed,
    to: text,
    subject: text.optional(),
    subject_contains: text.optional(),
    contains: text.optional(),
  }),
  "http.status": z.strictObject({
    ...timed,
    url: text,
    equals: z.number().int().min(100).max(599),
  }),
  "http.json": z.strictObject({ ...timed, url: text, equals: jsonValue }),
  "db.count": z.strictObject({ ...timed, sql: text, equals: z.number().int().nonnegative() }),
  "db.row": z.strictObject({
    ...timed,
    sql: text,
    equals: z.union([z.number().int().nonnegative(), z.record(z.string(), jsonValue)]),
  }),
  "logs.entry": z.strictObject({ ...timed, filter: text, contains: text.optional() }),
  "github.pr": z.strictObject({
    ...timed,
    repo: text,
    title_contains: text.optional(),
    state: z.enum(["open", "closed", "merged"]).optional(),
  }),
  "logs.contains": z.strictObject({ ...timed, filter: text }),
};
type ExpectKind = keyof typeof expectParameters;
export const expectKinds = Object.keys(expectParameters) as ExpectKind[];
export type ExpectSpec = {
  [K in ExpectKind]: { [P in K]: z.output<(typeof expectParameters)[K]> };
}[ExpectKind];

export type ExpectInput = {
  [K in ExpectKind]: { [P in K]: z.input<(typeof expectParameters)[K]> };
}[ExpectKind];

export const expectSchema = z.unknown().transform((input, ctx): ExpectSpec => {
  if (
    input === null ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 1
  ) {
    ctx.addIssue({ code: "custom", message: "expect must contain exactly one type" });
    return z.NEVER;
  }
  const [kind] = Object.keys(input);
  if (!Object.hasOwn(expectParameters, kind)) {
    ctx.addIssue({ code: "custom", message: `unknown expect type ${kind}` });
    return z.NEVER;
  }
  const result = expectParameters[kind as ExpectKind].safeParse(Object.values(input)[0]);
  if (!result.success) {
    for (const issue of result.error.issues)
      ctx.addIssue({ ...issue, path: [kind, ...issue.path] });
    return z.NEVER;
  }
  return { [kind]: result.data } as ExpectSpec;
});

const actorSchema = z.strictObject({
  role: text.optional(),
  kind: z.enum(["user", "system"]).optional(),
  lease: text.optional(),
  views: z.array(text).optional(),
  persona: text.optional(),
  count: z
    .number()
    .int()
    .positive()
    .max(MAX_ACTOR_COUNT, `actor count must be at most ${MAX_ACTOR_COUNT}`)
    .optional(),
  tools: z.array(providerIdSchema).optional(),
});
const viewSchema = z.strictObject({
  surface: text,
  start: text.optional(),
  chat: text.optional(),
  owner: text.optional(),
  isolation: browserIsolationSchema.optional(),
  device: webDeviceSchema.optional(),
  popup: webPopupSchema.optional(),
});
const hookSchema = z.strictObject({
  hook: text,
  params: z.record(z.string(), jsonValue).optional(),
});
const budgetSchema = z.strictObject({
  actions: z.number().int().positive().optional(),
  minutes: z.number().positive().optional(),
  usd: z.number().positive().optional(),
});
const runBudgetSchema = budgetSchema.extend({
  enforcement: z.enum(["reported", "hard"]).optional(),
});
const defaultsShape = {
  modelSettings: modelSettingsSchema.optional(),
  lease: text.optional(),
  heal: z.enum(["auto", "review", "off"]).optional(),
  tier: z.enum(["T1", "T2", "T3", "T4"]).optional(),
  tags: z.array(text).optional(),
  prod: z.enum(["never", "safe"]).optional(),
  budget: runBudgetSchema.optional(),
  record: z.array(z.literal("rrweb")).optional(),
  actors: z.record(text, actorSchema).optional(),
  views: z.record(text, viewSchema).optional(),
  setup: z.array(hookSchema).optional(),
  teardown: z.array(hookSchema).optional(),
  expect_always: z.array(expectSchema).optional(),
};
function validateHealPolicy(flow: { tier?: string; heal?: string }, ctx: z.RefinementCtx) {
  if (flow.tier === "T1" && flow.heal === "auto")
    ctx.addIssue({ code: "custom", path: ["heal"], message: "T1 flows cannot use heal: auto" });
}
const defaultsSchema = z.strictObject(defaultsShape).superRefine(validateHealPolicy);
export const suiteSchema = z
  .strictObject({ ...defaultsShape, acceptance: acceptanceListSchema.optional() })
  .superRefine(validateHealPolicy);
const targetUrl = z.url().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}, "target URL must use HTTP(S) without credentials, query or fragment");
export const targetSchema = z.strictObject({
  // Immutable deployed artifact revision; required to establish same-version retry flakiness.
  revision: z
    .string()
    .regex(/^[a-f0-9]{40,64}$/)
    .optional(),
  sensitiveSelectors: z.array(z.string().min(1).max(512)).max(64).optional(),
  url: targetUrl,
  allow: z
    .array(
      z
        .string()
        .regex(
          /^(?:\*\.)?(?:localhost|(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)$/i,
          "expected an exact hostname or *.domain"
        )
    )
    .min(1),
  access: providerIdSchema.optional(),
  prodSafeOnly: z.boolean().optional(),
  systems: z
    .strictObject({
      db: text.optional(),
      logs: text.optional(),
      github: text.optional(),
      secrets: z.record(text, text).optional(),
    })
    .optional(),
});
export const qaConfigSchema = z.strictObject({
  budgets: z.partialRecord(z.enum(["T1", "T2", "T3", "T4"]), runBudgetSchema).optional(),
  confirmAbove: budgetSchema.optional(),
  judge: judgeConfigSchema.optional(),
  reviewer: judgeConfigSchema.optional(),
  judgeReviewers: z.array(z.string().trim().min(1).max(200)).optional(),
  quarantine: quarantinePolicySchema.optional(),
  classifier: judgeConfigSchema
    .omit({ confidenceThreshold: true })
    .extend({
      sourceFiles: z.array(z.string().min(1).max(512)).min(1).max(64).optional(),
    })
    .optional(),
  heal: z
    .strictObject({
      runtime: z.enum(["claude-code", "codex", "pi"]).optional(),
      model: gatewayModelSchema.optional(),
    })
    .refine((heal) => heal.runtime !== "pi" || !!heal.model, {
      message: "Pi requires heal.model",
      path: ["model"],
    })
    .optional(),
  projectId: projectIdSchema.optional(),
  timeZone: timeZoneSchema.optional(),
  defaults: defaultsSchema.optional(),
  targets: z.record(text, targetSchema).optional(),
});
export type SuiteSpec = z.output<typeof suiteSchema>;
export type QaConfig = z.output<typeof qaConfigSchema>;

const stepSchema = z
  .strictObject({
    id: text.optional(),
    actor: actorRef.optional(),
    do: z.union([text, z.record(text, text)]).optional(),
    run: text.optional(),
    expect: z.array(expectSchema).optional(),
    judge: text.optional(),
    save: z.record(text, text).optional(),
    level: z.enum(["semantic", "pixel", "hybrid"]).optional(),
    after: actorRef.optional(),
    wait_for: z.union([text, expectSchema]).optional(),
    together: names.optional(),
    within: duration.optional(),
  })
  .refine(
    (step) =>
      step.do !== undefined ||
      step.run !== undefined ||
      step.expect !== undefined ||
      step.wait_for !== undefined,
    "step requires do, run, expect, or wait_for"
  );

const flowDeclarationSchema = z.strictObject({
  ...defaultsShape,
  key: text,
  covers: coversSchema.optional(),
  traceability: flowTraceabilitySchema.optional(),
  status: z.enum(["draft", "active"]).optional(),
  name: text,
  story: text,
  version: z.number().int().positive().default(1),
  prod: z.enum(["never", "safe"]).default("never"),
  actors: z
    .record(text, actorSchema)
    .refine((value) => Object.keys(value).length > 0, "at least one actor is required"),
  views: z.record(text, viewSchema),
  steps: z.array(stepSchema).default([]),
  run: z
    .custom<ProgramRun>((value) => typeof value === "function", "run must be a function")
    .optional(),
});

export function createFlowSchema(
  providers: ProviderRegistry,
  criteria?: readonly AcceptanceCriterion[]
) {
  return flowDeclarationSchema.superRefine((flow, ctx) => {
    validateHealPolicy(flow, ctx);
    if (criteria) {
      const ids = new Set(criteria.map(({ id }) => id));
      flow.covers?.forEach((id, index) => {
        if (!ids.has(id))
          ctx.addIssue({
            code: "custom",
            path: ["covers", index],
            message: `unknown acceptance id "${id}" in this suite`,
          });
      });
    }
    if (flow.run ? flow.steps.length > 0 : flow.steps.length === 0)
      ctx.addIssue({ code: "custom", path: ["steps"], message: "provide either steps or run" });
    if (flow.run)
      for (const name of ["expect", "together", "signal", "then"])
        if (Object.hasOwn(flow.actors, name))
          ctx.addIssue({
            code: "custom",
            path: ["actors", name],
            message: "reserved program context name",
          });
    const check = (value: string, choices: object, path: (string | number)[], label: string) => {
      if (!Object.hasOwn(choices, value))
        ctx.addIssue({ code: "custom", path, message: `unknown ${label} ${value}` });
    };
    const checkCapability = (kind: "surface" | "tool", id: string, path: (string | number)[]) => {
      try {
        return providers.resolve(kind, id);
      } catch (error) {
        ctx.addIssue({ code: "custom", path, message: (error as Error).message });
      }
    };
    for (const [name, view] of Object.entries(flow.views)) {
      const surface = checkCapability("surface", view.surface, ["views", name, "surface"]);
      if (
        view.isolation &&
        surface &&
        (surface.provider !== "open-qa" ||
          !["web", "telegram", "discord", "email"].includes(surface.id))
      )
        ctx.addIssue({
          code: "custom",
          path: ["views", name, "isolation"],
          message: "Browser isolation requires a stage-managed view",
        });
      if (view.surface !== "web" && (view.device || view.popup))
        ctx.addIssue({
          code: "custom",
          path: ["views", name],
          message: "device and popup require a web surface",
        });
      if (view.owner) check(view.owner, flow.actors, ["views", name, "owner"], "actor");
    }
    for (const [name, actor] of Object.entries(flow.actors)) {
      actor.views?.forEach((view, i) =>
        check(view, flow.views, ["actors", name, "views", i], "view")
      );
      actor.tools?.forEach((tool, i) =>
        checkCapability("tool", tool, ["actors", name, "tools", i])
      );
    }
    const checkExpect = (expect: ExpectSpec, path: (string | number)[]) => {
      for (const [kind, params] of Object.entries(expect)) {
        if (params.view) check(params.view, flow.views, [...path, kind, "view"], "view");
        if (
          Object.hasOwn(webEvidenceParameters, kind) &&
          (params.view
            ? flow.views[params.view]?.surface !== "web"
            : !Object.values(flow.views).some((view) => view.surface === "web"))
        )
          ctx.addIssue({
            code: "custom",
            path: [...path, kind, "view"],
            message: "Expected a web view",
          });
      }
    };
    flow.expect_always?.forEach((expect, i) => {
      checkExpect(expect, ["expect_always", i]);
      if ("web.visual" in expect || "web.a11y" in expect)
        ctx.addIssue({
          code: "custom",
          path: ["expect_always", i],
          message: "Visual and accessibility checks require an explicit step",
        });
    });
    const stepIds = new Set<string>();
    flow.steps.forEach((step, i) => {
      if (!step.id) return;
      if (stepIds.has(step.id))
        ctx.addIssue({
          code: "custom",
          path: ["steps", i, "id"],
          message: `duplicate step id ${step.id}`,
        });
      stepIds.add(step.id);
    });
    flow.steps.forEach((step, i) => {
      const checkStepActor = (actor: string, path: (string | number)[]) => {
        if (step.together?.includes(actor) && !Object.hasOwn(flow.actors, actor)) {
          const instance = /^(.+)-([1-9]\d*)$/.exec(actor);
          const group =
            instance &&
            Object.entries(flow.actors).find(
              ([name, spec]) =>
                name === instance[1] &&
                (spec.count ?? 1) > 1 &&
                Number(instance[2]) <= (spec.count ?? 1)
            );
          if (group) {
            ctx.addIssue({
              code: "custom",
              path,
              message: `together does not support counted actors yet: ${group[0]}`,
            });
            return;
          }
        }
        check(actor, flow.actors, path, "actor");
      };
      const after = typeof step.after === "string" ? [step.after] : step.after;
      after?.forEach((id, index) => {
        if (!stepIds.has(id))
          ctx.addIssue({
            code: "custom",
            path: ["steps", i, "after", ...(Array.isArray(step.after) ? [index] : [])],
            message: `unknown step id ${id}`,
          });
      });
      if (step.do && typeof step.do !== "string")
        for (const actor of Object.keys(step.do)) checkStepActor(actor, ["steps", i, "do", actor]);
      const actors = typeof step.actor === "string" ? [step.actor] : step.actor;
      actors?.forEach((actor, index) =>
        check(
          actor,
          flow.actors,
          ["steps", i, "actor", ...(Array.isArray(step.actor) ? [index] : [])],
          "actor"
        )
      );
      step.together?.forEach((actor, j) => checkStepActor(actor, ["steps", i, "together", j]));
      step.expect?.forEach((expect, j) => checkExpect(expect, ["steps", i, "expect", j]));
      if (step.wait_for && typeof step.wait_for !== "string") {
        checkExpect(step.wait_for, ["steps", i, "wait_for"]);
        if ("web.visual" in step.wait_for || "web.a11y" in step.wait_for)
          ctx.addIssue({
            code: "custom",
            path: ["steps", i, "wait_for"],
            message: "Visual and accessibility checks require expect",
          });
      }
    });
  });
}
export const flowSchema = createFlowSchema(new ProviderRegistry());
/** Runtime context attached by source loaders. Symbols are not part of the flow declaration. */
export const flowAcceptance = Symbol("flowAcceptance");
export type FlowSpec = z.output<typeof flowSchema> & {
  [flowAcceptance]?: Pick<AcceptanceSnapshot, "criteria"> & Partial<AcceptanceSnapshot>;
};
export type FlowInput = z.input<typeof flowSchema>;

type ActorIndexes<N extends number, T extends unknown[] = []> = T["length"] extends
  | N
  | typeof MAX_ACTOR_COUNT
  ? never
  : [...T, unknown]["length"] | ActorIndexes<N, [...T, unknown]>;
type ProgramActorNames<A extends FlowInput["actors"]> = {
  [K in keyof A & string]: A[K] extends { kind: "system" }
    ? never
    : A[K] extends { count: infer N extends number }
      ? number extends N
        ? K | `${K}-${number}`
        : N extends 1
          ? K
          : `${K}-${ActorIndexes<N>}`
      : K;
}[keyof A & string];

export function defineFlow<const A extends FlowInput["actors"]>(
  flow: Omit<FlowInput, "actors" | "run"> & {
    actors: A;
    run: (context: ProgramContext<ProgramActorNames<A>>) => Promise<void>;
  }
): FlowInput;
export function defineFlow<T extends FlowInput & { run?: never }>(flow: T): T;
export function defineFlow(flow: FlowInput): FlowInput {
  return flow;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function mergeFlowDefaults(...layers: unknown[]): unknown {
  let result: unknown = {};
  for (const layer of layers) {
    if (!isObject(layer) || !isObject(result)) {
      result = layer;
      continue;
    }
    const merged = { ...result };
    for (const [key, value] of Object.entries(layer)) {
      Object.defineProperty(merged, key, {
        value:
          isObject(value) && isObject(merged[key]) ? mergeFlowDefaults(merged[key], value) : value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    result = merged;
  }
  return result;
}

export function parseFlow(
  input: unknown,
  config: unknown = {},
  suite: unknown = {},
  providers?: ProviderRegistry
): FlowSpec {
  const parsedConfig = qaConfigSchema.parse(config);
  const parsedSuite = suiteSchema.parse(suite);
  const criteria = parsedSuite.acceptance ?? [];
  const flow: FlowSpec = createFlowSchema(providers ?? new ProviderRegistry(), criteria).parse(
    resolveFlowDefaults(input, parsedConfig, parsedSuite)
  );
  if (criteria.length) flow[flowAcceptance] = { criteria };
  return flow;
}

export function resolveFlowDefaults(
  input: unknown,
  config: QaConfig,
  suite: SuiteSpec = {}
): unknown {
  const { acceptance: _acceptance, ...defaults } = suite;
  const merged = mergeFlowDefaults(config.defaults ?? {}, defaults, input);
  const tier = isObject(merged) ? merged.tier : undefined;
  const budget =
    typeof tier === "string" ? config.budgets?.[tier as "T1" | "T2" | "T3" | "T4"] : undefined;
  return mergeFlowDefaults(budget ? { budget } : {}, merged);
}
