import {
  isDraftPath,
  lifecycleOf,
  runsOn,
  type FlowLifecycle,
  type FlowLifecycleStore,
  type FlowTrigger,
} from "@corvo/qa-engine";
import type { LoadedFlow } from "./flow-loader";

export const NO_LIFECYCLE_NOTICE =
  "Flow lifecycle not applied: QA_DATABASE_URL is not set. Using file rules: flows under drafts/ or with status: draft are skipped in directory runs.";

export function fileDraft({ flow, definitions }: Pick<LoadedFlow, "flow" | "definitions">) {
  return flow.status === "draft" || isDraftPath(definitions.flow.source);
}

/** Directory runs are suite triggers; naming one flow file is a manual trigger. */
export async function selectByLifecycle<T extends Pick<LoadedFlow, "flow" | "definitions">>(
  flows: readonly T[],
  trigger: FlowTrigger,
  store: FlowLifecycleStore | undefined,
  output: (line: string) => void
): Promise<T[]> {
  if (!store) {
    if (trigger === "manual") return [...flows];
    if (!process.env.QA_DATABASE_URL) output(NO_LIFECYCLE_NOTICE);
    return flows.filter((flow) => !fileDraft(flow));
  }
  let states: Awaited<ReturnType<FlowLifecycleStore["states"]>>;
  try {
    states = await store.states(flows.map(({ flow }) => flow.key));
  } catch {
    // PostgreSQL errors can contain connection details.
    throw new Error(
      "Cannot read flow lifecycle states; check QA_DATABASE_URL and applied migrations"
    );
  }
  const status = (item: T): FlowLifecycle =>
    lifecycleOf(states.get(item.flow.key), item.definitions.flow.sha256);
  const selected = flows.filter((item) => runsOn(status(item), trigger));
  const skipped = flows.filter((item) => !selected.includes(item));
  if (trigger === "manual") {
    if (skipped[0])
      throw new Error(
        `Flow ${skipped[0].flow.key} is retired and no longer runs. A new key starts a new draft.`
      );
    for (const item of selected) {
      const current = status(item);
      if (current === "draft" || current === "review")
        output(
          `${item.flow.key} · ${current} · this manual run becomes its first run; review the replay, then run pnpm qa accept ${item.flow.key}`
        );
    }
    return selected;
  }
  if (skipped.length) {
    const counts = new Map<FlowLifecycle, number>();
    for (const item of skipped) counts.set(status(item), (counts.get(status(item)) ?? 0) + 1);
    output(
      `Skipped ${skipped.length} flow(s) by lifecycle: ${[...counts].map(([name, count]) => `${count} ${name}`).join(", ")}. Run one flow file to give a draft its first run.`
    );
  }
  const unrecorded = skipped.filter(
    (item) => !states.has(item.flow.key) && !fileDraft(item)
  ).length;
  if (!selected.length && unrecorded)
    throw new Error(
      `No active flows match the selection. ${unrecorded} flow(s) outside drafts/ have no lifecycle record; adopt existing flows once with pnpm qa accept --baseline <directory>.`
    );
  return selected;
}
