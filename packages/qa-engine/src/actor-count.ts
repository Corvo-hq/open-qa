import { RESOURCE_KINDS } from "./lease-variables";
import { MAX_ACTOR_COUNT, type FlowSpec } from "./flow";
import type { CompileIssue } from "./compile";

type Step = FlowSpec["steps"][number];
const list = (value: string | string[] | undefined) =>
  typeof value === "string" ? [value] : (value ?? []);

export function expandActorCount(
  flow: FlowSpec,
  fail: (path: CompileIssue["path"], message: string) => void
) {
  const groups = new Map(
    Object.entries(flow.actors).map(([name, spec]) => {
      const count = spec.count ?? 1;
      if (!Number.isInteger(count) || count < 1 || count > MAX_ACTOR_COUNT) {
        fail(
          ["actors", name, "count"],
          `actor count must be an integer from 1 to ${MAX_ACTOR_COUNT}`
        );
        return [name, [name] as string[]] as const;
      }
      if (spec.kind === "system" && (spec.count ?? 1) > 1)
        fail(["actors", name, "count"], "system actor count greater than 1 is not supported");
      if (
        (spec.count ?? 1) > 1 &&
        spec.lease &&
        spec.lease.split("+").some((kind) => !(RESOURCE_KINDS as readonly string[]).includes(kind))
      )
        fail(
          ["actors", name, "lease"],
          "count requires typed lease kinds so each actor gets independent resources"
        );
      return [
        name,
        (spec.count ?? 1) > 1 && spec.kind !== "system"
          ? Array.from({ length: spec.count! }, (_, i) => `${name}-${i + 1}`)
          : [name],
      ] as const;
    })
  );
  if (![...groups.values()].some((group) => group.length > 1))
    return {
      flow,
      sourceIndices: flow.steps.map((_, i) => i),
      rebindVariables: <T>(value: T, _actor: string, _path: CompileIssue["path"]): T => value,
    };
  const actors: FlowSpec["actors"] = {};
  for (const [name, spec] of Object.entries(flow.actors)) {
    for (const actor of groups.get(name)!) {
      if (Object.hasOwn(actors, actor) || (actor !== name && Object.hasOwn(flow.actors, actor)))
        fail(["actors", name, "count"], `generated actor name collision: ${actor}`);
      actors[actor] = {
        ...spec,
        count: 1,
        views:
          spec.views ??
          Object.keys(flow.views).filter(
            (view) =>
              flow.views[view].owner === name || (!flow.views[view].owner && spec.kind !== "system")
          ),
      };
    }
  }
  const users = Object.keys(flow.actors).filter((name) => flow.actors[name].kind !== "system");
  const used = new Set(flow.steps.flatMap((s) => (s.id ? [s.id] : [])));
  const ids = flow.steps.map((s, i) => {
    if (s.id) return s.id;
    let id = `step-${i + 1}`;
    while (used.has(id)) id += "_";
    used.add(id);
    return id;
  });
  const owners = flow.steps.map((s) => {
    const names = list(s.actor);
    const actions = typeof s.do === "object" ? Object.keys(s.do) : [];
    if (
      names.length > 1 ||
      actions.length > 1 ||
      (names.length && actions.length && names[0] !== actions[0])
    )
      return undefined;
    return names.length === 1
      ? names[0]
      : actions.length === 1
        ? actions[0]
        : users.length === 1
          ? users[0]
          : undefined;
  });
  const stepNames = flow.steps.map((_, i) => {
    const group = groups.get(owners[i] ?? "") ?? [];
    return group.length > 1 ? group.map((actor) => `${ids[i]}-${actor}`) : [ids[i]];
  });
  const generated = new Set<string>();
  stepNames.forEach((names, i) =>
    names.forEach((name) => {
      if (generated.has(name) || (name !== ids[i] && used.has(name)))
        fail(["steps", i, "id"], `generated step id collision: ${name}`);
      generated.add(name);
    })
  );
  const steps: Step[] = [];
  const sourceIndices: number[] = [];
  const actorNames = [...groups.keys()].sort((a, b) => b.length - a.length);
  function rebind<T>(
    value: T,
    owner: string | undefined,
    actor: string | undefined,
    path: CompileIssue["path"]
  ): T {
    if (typeof value === "string")
      return value.replace(
        /(\{\{\s*vars\.)([\w.-]+)(\s*\}\})/g,
        (template, prefix: string, reference: string, suffix: string) => {
          const sender = actorNames.find((name) => reference.startsWith(`${name}.`));
          if (!sender || groups.get(sender)!.length < 2) return template;
          if (sender === owner)
            return `${prefix}${actor}${reference.slice(sender.length)}${suffix}`;
          fail(
            path,
            `variable from counted actor ${sender} is ambiguous; use an explicit instance name`
          );
          return template;
        }
      ) as T;
    if (Array.isArray(value))
      return value.map((item: unknown, i) => rebind(item, owner, actor, [...path, i])) as T;
    if (value !== null && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          rebind(item, owner, actor, [...path, key]),
        ])
      ) as T;
    return value;
  }
  flow.steps.forEach((step, i) => {
    const owner = owners[i];
    const group = groups.get(owner ?? "") ?? [];
    const instances = group.length > 1 ? group : [owner];
    instances.forEach((actor, instance) => {
      const after = list(step.after).flatMap((id) => {
        const dependency = ids.indexOf(id);
        if (dependency < 0) return [id];
        return owner === owners[dependency] && group.length > 1
          ? [stepNames[dependency][instance]]
          : stepNames[dependency];
      });
      const rebound = rebind(step, owner, actor, ["steps", i]);
      let waitFor = rebound.wait_for;
      if (typeof waitFor === "string") {
        const sender = waitFor.slice(0, waitFor.lastIndexOf("."));
        if ((groups.get(sender)?.length ?? 0) > 1) {
          if (sender === owner) waitFor = `${actor}${waitFor.slice(sender.length)}`;
          else fail(["steps", i, "wait_for"], `signal from counted actor ${sender} is ambiguous`);
        }
      }
      steps.push({
        ...rebound,
        id: stepNames[i][instance],
        ...(actor && (group.length > 1 || step.actor === undefined) ? { actor } : {}),
        ...(typeof rebound.do === "object" &&
        Object.keys(rebound.do).length === 1 &&
        actor &&
        Object.keys(rebound.do)[0] === owner
          ? { do: { [actor]: rebound.do[owner!] } }
          : {}),
        ...(step.after !== undefined
          ? { after: typeof step.after === "string" && after.length === 1 ? after[0] : after }
          : {}),
        ...(waitFor !== undefined ? { wait_for: waitFor } : {}),
      });
      sourceIndices.push(i);
    });
  });
  return {
    flow: { ...flow, actors, steps },
    sourceIndices,
    rebindVariables: <T>(value: T, actor: string, path: CompileIssue["path"]): T => {
      const owner = [...groups].find(([, instances]) => instances.includes(actor))?.[0];
      return rebind(value, owner, actor, path);
    },
  };
}
