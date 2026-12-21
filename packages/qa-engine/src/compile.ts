import { webEvidenceParameters } from "./protocol/web";
import { invariantConditions } from "./invariant-conditions";
import { expandActorCount } from "./actor-count";
import { createHash } from "node:crypto";
import { createFlowSchema, flowAcceptance, type ExpectSpec, type FlowSpec } from "./flow";
import type {
  CompiledStep,
  ExecutionBarrier,
  ExecutionLane,
  ExecutionPlan,
} from "./execution-plan";
import { ProviderRegistry, type ProviderPlacement, type ProviderReference } from "./providers";
import type { Condition } from "./protocol";

export interface CompileIssue {
  path: (string | number)[];
  message: string;
}
export interface CompileSource {
  file: string;
  position(path: (string | number)[]): { line: number; col: number };
}

export class CompileError extends Error {
  constructor(
    public readonly issues: CompileIssue[],
    source?: CompileSource
  ) {
    super(
      issues
        .map(({ path, message }) => {
          const { line, col } = source?.position(path) ?? { line: 1, col: 1 };
          const field =
            path
              .map((part, i) => (typeof part === "number" ? `[${part}]` : `${i ? "." : ""}${part}`))
              .join("") || "$";
          return `${source?.file ?? "<flow>"}:${line}:${col} ${field}: ${message}`;
        })
        .join("\n")
    );
    this.name = "CompileError";
  }
}

function prose(text: string): string {
  const punctuation: Record<string, string> = {
    "，": ",",
    "。": ".",
    "：": ":",
    "；": ";",
    "！": "!",
    "？": "?",
    "（": "(",
    "）": ")",
    "「": '"',
    "」": '"',
    "『": "'",
    "』": "'",
  };
  return text
    .replace(/[\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF5E]/g, (char) =>
      String.fromCharCode(char.charCodeAt(0) - 0xfee0)
    )
    .replace(/[，。：；！？（）「」『』]/g, (char) => punctuation[char])
    .replace(/\s+/g, " ")
    .trim();
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  );
}
const list = (value: string | string[] | undefined): string[] =>
  typeof value === "string" ? [value] : (value ?? []);
// A signal is named after the actor that sends it; actor names may contain dots, names may not.
const SIGNAL = /^(.+)\.([A-Za-z_][\w-]*)$/;

// Returns the step IDs along a dependency path from `from` to `to`, or null when there is none.
function dependencyPath(
  from: string,
  to: string,
  edges: ReadonlyMap<string, readonly string[]>
): string[] | null {
  const seen = new Set<string>();
  const visit = (id: string): string[] | null => {
    if (id === to) return [id];
    if (seen.has(id)) return null;
    seen.add(id);
    for (const next of edges.get(id) ?? []) {
      const rest = visit(next);
      if (rest) return [id, ...rest];
    }
    return null;
  };
  return visit(from);
}

export function compile(
  input: FlowSpec,
  source?: CompileSource,
  options: {
    providers?: ProviderRegistry;
    target?: { name: string; access?: string; protected?: boolean; placement?: ProviderPlacement };
  } = {}
): ExecutionPlan {
  const registry = options.providers ?? new ProviderRegistry();
  // Reuse schema checks, then detach JSON parameters that Zod may retain by reference.
  const acceptance = input[flowAcceptance];
  const result = createFlowSchema(registry, acceptance?.criteria ?? []).safeParse(input);
  if (!result.success)
    throw new CompileError(
      result.error.issues.map((issue) => ({
        path: issue.path.filter((key): key is string | number => typeof key !== "symbol"),
        message: issue.message,
      })),
      source
    );
  const { run, ...declaration } = result.data;
  const inputFlow = structuredClone(declaration);
  const issues: CompileIssue[] = [];
  const fail = (path: CompileIssue["path"], message: string) => {
    issues.push({ path, message });
  };
  const references = new Map<string, ProviderReference>();
  const addCapability = (
    kind: ProviderReference["kind"],
    id: string,
    path: CompileIssue["path"]
  ) => {
    try {
      const target = options.target;
      if (kind === "surface" && id === "telegram" && target?.protected)
        throw new Error("Telegram requires a non-production target");
      const reference = registry.resolve(kind, id, target?.name, target?.placement);
      if (kind !== "access" && target?.protected && reference.provider !== "open-qa")
        throw new Error(`Custom ${kind} ${id} requires a non-production target`);
      references.set(`${kind}/${id}`, reference);
    } catch (error) {
      fail(path, (error as Error).message);
    }
  };
  for (const [view, spec] of Object.entries(inputFlow.views))
    addCapability("surface", spec.surface, ["views", view, "surface"]);
  for (const [actor, spec] of Object.entries(inputFlow.actors))
    spec.tools?.forEach((tool, i) => addCapability("tool", tool, ["actors", actor, "tools", i]));
  if (options.target?.access)
    addCapability("access", options.target.access, ["target", options.target.name, "access"]);
  inputFlow.steps.forEach((step, i) =>
    step.together?.forEach((actor, j) => {
      if ((inputFlow.actors[actor].count ?? 1) > 1)
        fail(["steps", i, "together", j], `together does not support counted actors yet: ${actor}`);
    })
  );
  if (issues.length) throw new CompileError(issues, source);
  const expanded = expandActorCount(inputFlow, fail);
  if (issues.length) throw new CompileError(issues, source);
  const flow = expanded.flow;
  const coveredAcceptance = acceptance?.criteria
    .filter(({ id }) => flow.covers?.includes(id))
    .map(({ id, text }) => ({ id, text }));
  for (const [view, spec] of Object.entries(flow.views))
    if (spec.surface === "discord" && !spec.chat)
      fail(["views", view, "chat"], "Discord views require chat");
  const users = Object.keys(flow.actors).filter((name) => flow.actors[name].kind !== "system");
  if (users.length === 0) fail(["actors"], "at least one user actor is required");
  const lanes: ExecutionLane[] = Object.entries(flow.actors).map(([actor, spec]) => {
    const views =
      spec.views ??
      Object.keys(flow.views).filter(
        (view) =>
          flow.views[view].owner === actor || (!flow.views[view].owner && spec.kind !== "system")
      );
    return {
      actor,
      kind: spec.kind ?? "user",
      spec: { ...spec, count: 1, kind: spec.kind ?? "user", views: [...views] },
      views: [...views],
      steps: [],
    };
  });
  const usedIds = new Set(flow.steps.flatMap((step) => (step.id ? [step.id] : [])));
  const ids = flow.steps.map((step, i) => {
    if (step.id) return step.id;
    let id = `step-${i + 1}`;
    while (usedIds.has(id)) id += "_";
    usedIds.add(id);
    return id;
  });
  const conditions = (expectations: ExpectSpec[], views: string[]): Condition[] =>
    expectations.map((expectation) => {
      const [type, params] = Object.entries(expectation)[0];
      const extendedWeb = Object.hasOwn(webEvidenceParameters, type);
      const surface = extendedWeb
        ? ["web"]
        : type.startsWith("web.")
          ? ["web", "testapp"]
          : [type.split(".")[0]];
      const candidates = views.filter((name) => surface.includes(flow.views[name].surface));
      return structuredClone({
        type,
        ...Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)),
        ...(!params.view && candidates.length === 1 ? { view: candidates[0] } : {}),
      });
    });
  const expectAlways = conditions(flow.expect_always ?? [], []);
  for (const lane of lanes) {
    lane.expectAlways = expectAlways.flatMap((condition, i) =>
      invariantConditions([condition], lane, flow.views).map((bound) =>
        structuredClone(expanded.rebindVariables(bound, lane.actor, ["expect_always", i]))
      )
    );
  }
  expectAlways.forEach((condition, i) => {
    if (!lanes.some((lane) => invariantConditions([condition], lane, flow.views).length))
      expanded.rebindVariables(condition, "", ["expect_always", i]);
  });
  if (flow.prod === "safe") {
    if (run)
      fail(["run"], "prod: safe cannot execute program flows without a read-only declaration");
    for (const phase of ["setup", "teardown"] as const)
      flow[phase]?.forEach((_hook, i) =>
        fail(
          [phase, i, "hook"],
          "prod: safe cannot execute hook without a read-only declaration; read-only hook metadata is not supported in P1"
        )
      );
  }
  const allSteps: CompiledStep[] = [];
  const barriers: ExecutionBarrier[] = [];
  const previous = new Map<string, string>();
  flow.steps.forEach((step, i) => {
    if (step.together) {
      const instructions = step.do;
      if (
        step.actor ||
        !step.do ||
        step.run ||
        step.together.some((actor) => !users.includes(actor)) ||
        (typeof instructions === "object" &&
          (Object.keys(instructions).length !== step.together.length ||
            step.together.some((actor) => !(actor in instructions))))
      ) {
        fail(
          ["steps", i, "together"],
          "together requires user actors, do for every participant, and no actor or run"
        );
        return;
      }
      barriers.push({ id: ids[i], actors: [...step.together], after: [] });
    }
    const selected = list(step.actor);
    const doActors = step.do && typeof step.do !== "string" ? Object.keys(step.do) : [];
    if (
      !step.together &&
      (selected.length > 1 ||
        doActors.length > 1 ||
        (typeof step.do === "object" && doActors.length === 0) ||
        (selected.length && doActors.length && selected[0] !== doActors[0]))
    ) {
      fail(
        ["steps", i, selected.length > 1 ? "actor" : "do"],
        "a step must select exactly one actor; multi-actor steps are not supported yet"
      );
      return;
    }
    if (!step.together && !selected.length && !doActors.length && users.length > 1) {
      fail(
        ["steps", i, "actor"],
        "a step must name its actor when the flow has more than one user actor"
      );
      return;
    }
    // The conductor runs user lanes only; reject what it would refuse before provisioning.
    const single = selected[0] ?? doActors[0];
    if (!step.together && single && flow.actors[single]?.kind === "system")
      fail(
        ["steps", i, selected.length ? "actor" : "do"],
        `step ${ids[i]} runs on system actor ${single}; the conductor does not support steps on system actors yet`
      );
    if (step.run !== undefined)
      fail(["steps", i, "run"], `step ${ids[i]} uses run; the conductor does not support run yet`);
    for (const actor of step.together ?? [single ?? users[0]]) {
      const lane = lanes.find((lane) => lane.actor === actor);
      if (!lane) continue;
      if (lane.views.some((view) => flow.views[view].surface === "discord")) {
        const action = typeof step.do === "string" ? step.do : (step.do?.[actor] ?? "");
        if (
          /discord_(?!(?:read|wait_for|open_button)\b)\w+|slash\s+(?:command|指令)|interaction\s+button|custom_id|(?:run|send|execute|invoke|type|use|enter|press)\s+(?:the\s+)?\/(?:stop|steer)\b|(?:執行|輸入|送出|發送)\s*\/(?:stop|steer)\b|斜線指令|互動按鈕|(?:click|press)\s+(?:the\s+)?(?:Retry|Stop)\s+button\b/i.test(
            action
          ) ||
          /(?:^|[.!?;\n]\s*|\bthen\s+)(?:(?:I|you|agent)\s+(?:should\s+|must\s+)?|please\s+)?(?:reply\s+to|post\s+(?:a\s+)?(?:reply|message)|respond\s+to|send\s+(?:a\s+)?message)\b[^.!?\n]{0,100}\b(?:Discord|card)\b/i.test(
            action
          ) ||
          /(?:^|[。！？；\n]\s*|(?:然後|並)\s*)(?:請\s*)?(?:在\s*Discord\s*(?:回覆|送出|發送|傳送)|回覆\s*(?:Discord|卡片))/.test(
            action
          )
        )
          fail(["steps", i, "do"], "Discord supports observation and URL buttons only");
      }
      if (step.save && Object.keys(step.save).length > 0 && step.do === undefined)
        fail(["steps", i, "save"], "save requires do: the agent saves the values with vars_set");
      if (typeof step.wait_for === "string") {
        const signal = SIGNAL.exec(step.wait_for);
        if (!signal)
          fail(
            ["steps", i, "wait_for"],
            "wait_for must name a signal as <actor>.<signal> or be an expect"
          );
        else if (!users.includes(signal[1]))
          fail(["steps", i, "wait_for"], `unknown user actor ${signal[1]}`);
      }
      const compiled: CompiledStep = {
        id: step.together ? `${ids[i]}/${actor}` : ids[i],
        ...(step.together ? { barrier: ids[i] } : {}),
        sourceIndex: i,
        actor,
        after: [
          ...new Set([...(previous.has(actor) ? [previous.get(actor)!] : []), ...list(step.after)]),
        ],
        ...(step.do !== undefined
          ? { do: typeof step.do === "string" ? step.do : step.do[actor] }
          : {}),
        ...(step.run !== undefined ? { run: step.run } : {}),
        expect: conditions(step.expect ?? [], lane.views),
        ...(step.judge !== undefined ? { judge: step.judge } : {}),
        save: step.save ?? {},
        level: step.level ?? "hybrid",
        ...(step.within !== undefined ? { within: step.within } : {}),
        ...(step.wait_for !== undefined
          ? {
              waitFor:
                typeof step.wait_for === "string"
                  ? step.wait_for
                  : conditions([step.wait_for], lane.views)[0],
            }
          : {}),
        stepHash: "",
      };
      for (const condition of [
        ...compiled.expect,
        ...(typeof compiled.waitFor === "object" ? [compiled.waitFor] : []),
      ]) {
        if (
          Object.hasOwn(webEvidenceParameters, condition.type) &&
          (typeof condition.view !== "string" || !lane.views.includes(condition.view))
        )
          fail(["steps", i], `${condition.type} requires an actor-owned web view`);
      }
      const referencedViews = [...lane.views];
      for (const condition of [
        ...compiled.expect,
        ...expectAlways,
        ...(typeof compiled.waitFor === "object" ? [compiled.waitFor] : []),
      ])
        if (typeof condition.view === "string") referencedViews.push(condition.view);
      const { id: _id, sourceIndex: _index, after: _after, stepHash: _hash, ...meaning } = compiled;
      compiled.stepHash = createHash("sha256")
        .update(
          canonical({
            version: flow.version,
            ...(flow.traceability && { traceability: flow.traceability }),
            ...(coveredAcceptance?.length && { acceptance: coveredAcceptance }),
            actor: lane.spec,
            step: {
              ...meaning,
              ...(meaning.do !== undefined ? { do: prose(meaning.do) } : {}),
              ...(meaning.judge !== undefined ? { judge: prose(meaning.judge) } : {}),
            },
            expectAlways: lane.expectAlways,
            views: Object.fromEntries(
              [...new Set(referencedViews)].sort().map((name) => [name, flow.views[name]])
            ),
          })
        )
        .digest("hex");
      if (step.together) {
        if (usedIds.has(compiled.id))
          fail(["steps", i, "id"], `generated step ID conflicts with ${compiled.id}`);
        usedIds.add(compiled.id);
        barriers.at(-1)!.after.push(compiled.id);
      }
      lane.steps.push(compiled);
      allSteps.push(compiled);
      previous.set(actor, step.together ? ids[i] : compiled.id);
    }
  });
  const stepsById = new Map(allSteps.map((step) => [step.id, step]));
  const edges = new Map(allSteps.map((step) => [step.id, step.after]));
  for (const barrier of barriers) edges.set(barrier.id, barrier.after);
  for (const [id, dependencies] of edges) {
    for (const dependency of dependencies) {
      const cycle = dependencyPath(dependency, id, edges);
      if (cycle && barriers.length > 0) {
        const step = stepsById.get(id);
        fail(
          ["steps", step?.sourceIndex ?? flow.steps.findIndex((item) => item.id === id), "after"],
          `dependency cycle ${[id, ...cycle].join(" -> ")}`
        );
      }
    }
  }
  // Each lane depends on its own previous step, so a forward edge within a lane forms a cycle.
  // Edges across lanes may point forward; only a closed loop is rejected.
  for (const step of allSteps) {
    const after = flow.steps[step.sourceIndex].after;
    list(after).forEach((dependency, index) => {
      const predecessor = stepsById.get(dependency);
      if (!predecessor) return;
      const path = ["steps", step.sourceIndex, "after", ...(Array.isArray(after) ? [index] : [])];
      if (predecessor === step) return fail(path, `step "${step.id}" waits for itself`);
      if (predecessor.actor === step.actor && predecessor.sourceIndex > step.sourceIndex)
        return fail(path, `step "${step.id}" waits for later step "${dependency}"`);
      const cycle = dependencyPath(dependency, step.id, edges);
      if (cycle) fail(path, `dependency cycle ${[step.id, ...cycle].join(" -> ")}`);
    });
  }
  for (const issue of issues)
    if (issue.path[0] === "steps" && typeof issue.path[1] === "number")
      issue.path[1] = expanded.sourceIndices[issue.path[1]];
  if (issues.length) throw new CompileError(issues, source);
  for (const step of allSteps) step.sourceIndex = expanded.sourceIndices[step.sourceIndex];
  return {
    ...(run ? { run } : {}),
    key: flow.key,
    name: flow.name,
    story: flow.story,
    version: flow.version,
    ...(flow.covers?.length && { covers: [...new Set(flow.covers)] }),
    ...(flow.traceability && { traceability: flow.traceability }),
    ...(acceptance && { acceptance: structuredClone(acceptance) }),
    prod: flow.prod,
    ...(flow.heal ? { heal: flow.heal } : {}),
    ...(flow.tier ? { tier: flow.tier } : {}),
    tags: flow.tags ?? [],
    ...(flow.lease !== undefined ? { lease: flow.lease } : {}),
    ...(flow.budget ? { budget: flow.budget } : {}),
    record: flow.record ?? [],
    views: flow.views,
    providers: [...references.values()],
    lanes,
    barriers,
    expectAlways,
    expectations: allSteps.map((step) => ({
      step: step.id,
      conditions: structuredClone(step.expect),
      ...(step.judge ? { judge: step.judge } : {}),
    })),
    hooks: { setup: flow.setup ?? [], teardown: flow.teardown ?? [] },
  };
}
