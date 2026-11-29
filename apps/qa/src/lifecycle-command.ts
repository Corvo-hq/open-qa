import { lstat } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { lifecycleOf, type FlowLifecycleStore, type FlowStatus } from "@corvo/qa-engine";
import { FileRunStore } from "./adapters/file-run-store";
import { runDirectory } from "./adapters/local-files";
import { QaDatabase, publicId } from "./db/database";
import { PgFlowStatus } from "./db/flow-status";
import { fileDraft } from "./flow-lifecycle";
import {
  loadConfig,
  loadFlowDocument,
  loadFlowDocuments,
  loadFlowKeys,
  type LoadedFlow,
} from "./flow-loader";

export interface LifecycleOptions {
  root?: string;
  project?: string;
  baseline?: string;
  by?: string;
  yes?: boolean;
}
export interface LifecycleAdapters {
  store?: FlowLifecycleStore;
  output?: (line: string) => void;
  interactive?: boolean;
  confirm?: (message: string) => Promise<boolean>;
}

const reasons = {
  draft: (flow: string) =>
    `${flow} · draft · no first run for its current definition. Run it once with pnpm qa run <flow file>, review the replay, then accept.`,
  changed: (flow: string) =>
    `${flow} · draft · the flow file changed after its first run. Run it again and review the new replay before accepting.`,
  active: (flow: string) => `${flow} · already active`,
  quarantined: (flow: string) =>
    `${flow} · quarantined · it was accepted earlier; use pnpm qa quarantine release ${flow} after fixing it.`,
  retired: (flow: string) => `${flow} · retired · it no longer runs; a new key starts a new draft.`,
} as const;

export async function lifecycleCommand(
  action: "accept" | "retire",
  flow: string | undefined,
  options: LifecycleOptions = {},
  adapters: LifecycleAdapters = {}
): Promise<number> {
  const output = adapters.output ?? console.log;
  const root = resolve(options.root ?? ".qa");
  if (action === "accept" && !!flow === !!options.baseline)
    throw new LifecycleInputError("accept requires either a flow key or --baseline <directory>");
  if (action === "retire" && !flow) throw new LifecycleInputError("retire requires a flow key");
  const confirm = async (message: string, allowYes: boolean) => {
    if (allowYes && options.yes) return true;
    if (!(adapters.interactive ?? Boolean(stdin.isTTY && stdout.isTTY)))
      throw new LifecycleInputError(
        allowYes
          ? "Confirmation required; pass --yes in non-interactive mode"
          : "Accepting a flow requires an interactive terminal: a person must watch its first run"
      );
    return (adapters.confirm ?? prompt)(message);
  };
  const by = options.by ?? userInfo().username;
  const definitions =
    action === "retire"
      ? []
      : options.baseline
        ? (await loadFlowDocuments(root, resolve(options.baseline))).filter(
            (item) => !fileDraft(item)
          )
        : [await findFlow(root, flow!)];
  let database: QaDatabase | undefined;
  try {
    let store = adapters.store;
    if (!store) {
      const project =
        options.project ?? process.env.QA_PROJECT_ID ?? (await loadConfig(root)).projectId;
      if (!publicId.safeParse(project).success)
        throw new LifecycleInputError("Flow lifecycle requires a valid QA project ID");
      if (!process.env.QA_DATABASE_URL)
        throw new LifecycleInputError(
          "Flow lifecycle requires QA_DATABASE_URL; its state lives in QA PostgreSQL"
        );
      database = new QaDatabase(process.env.QA_DATABASE_URL);
      store = new PgFlowStatus(database, project!);
    }
    if (options.baseline) return await baseline(store, definitions, by, output, confirm);
    if (action === "retire") return await retire(store, flow!, output, confirm);
    return await accept(store, root, definitions[0]!, by, output, confirm);
  } catch (error) {
    if (error instanceof LifecycleInputError) throw error;
    // eslint-disable-next-line preserve-caught-error -- PostgreSQL errors can contain credentials or recorded content.
    throw new Error(
      "QA flow lifecycle command failed; check the project ID, QA_DATABASE_URL and applied migrations"
    );
  } finally {
    await database?.close();
  }
}

class LifecycleInputError extends Error {}

async function accept(
  store: FlowLifecycleStore,
  root: string,
  definition: LoadedFlow,
  by: string,
  output: (line: string) => void,
  confirm: (message: string, allowYes: boolean) => Promise<boolean>
) {
  const key = definition.flow.key;
  const revision = definition.definitions.flow.sha256;
  const current = await store.get(key);
  const status = lifecycleOf(current, revision);
  if (status !== "review" || !current?.firstRun) {
    const changed = current?.status === "review" && status === "draft";
    output(reasons[changed ? "changed" : status === "review" ? "draft" : status](key));
    return status === "active" ? 0 : 1;
  }
  const run = current.firstRun;
  output(`${key} · review · first run ${run.runId} · ${new Date(run.at).toISOString()}`);
  output(`Replay: ${await replayLocation(root, run.runId)}`);
  const verdict = await localVerdict(root, run.runId);
  if (verdict) output(`First run verdict: ${verdict}`);
  if (
    !(await confirm(
      "Did you watch this replay and confirm the flow tests the intended behavior? [y/N] ",
      false
    ))
  ) {
    output(`${key} · still in review`);
    return 1;
  }
  const result = await store.accept(key, { revision, by });
  if (!result.ok) {
    output(reasons[result.reason](key));
    return 1;
  }
  output(`${key} · active · accepted by ${by}; suite runs include it from now on`);
  if (fileDraft(definition))
    output(
      `Its file is under drafts/ or marked status: draft. Move it out and drop the marker, keeping the key, so runs without QA_DATABASE_URL include it too.`
    );
  return 0;
}

async function retire(
  store: FlowLifecycleStore,
  flow: string,
  output: (line: string) => void,
  confirm: (message: string, allowYes: boolean) => Promise<boolean>
) {
  const current = await store.get(flow);
  if (current?.status !== "active" && current?.status !== "quarantined") {
    output(describeRefusal(flow, current));
    return current?.status === "retired" ? 0 : 1;
  }
  if (
    !(await confirm(
      `Retire ${flow}? It will never run again, and only a new key starts it over. [y/N] `,
      true
    ))
  ) {
    output(`${flow} · ${current.status} · not retired`);
    return 1;
  }
  const result = await store.retire(flow);
  if (!result.ok) {
    output(describeRefusal(flow, await store.get(flow)));
    return 1;
  }
  output(`${flow} · retired`);
  return 0;
}

function describeRefusal(flow: string, current: FlowStatus | undefined) {
  if (current?.status === "retired") return `${flow} · already retired`;
  return `${flow} · ${current?.status ?? "draft"} · only active or quarantined flows can be retired; leave an unaccepted flow out of the suite instead.`;
}

async function baseline(
  store: FlowLifecycleStore,
  definitions: LoadedFlow[],
  by: string,
  output: (line: string) => void,
  confirm: (message: string, allowYes: boolean) => Promise<boolean>
) {
  const keys = definitions.map(({ flow }) => flow.key).sort();
  const states = await store.states(keys);
  const adopt = keys.filter((key) => (states.get(key)?.status ?? "draft") === "draft");
  if (!adopt.length) {
    output(`Baseline · nothing to adopt; all ${keys.length} flow(s) are past draft`);
    return 0;
  }
  output(`Baseline · ${adopt.length} draft flow(s) become active without a first-run review:`);
  for (const key of adopt) output(`  ${key}`);
  if (keys.length > adopt.length)
    output(`${keys.length - adopt.length} flow(s) past draft keep their current state.`);
  if (
    !(await confirm(
      "Use this only once, to adopt flows that already ran before lifecycle tracking. Continue? [y/N] ",
      true
    ))
  ) {
    output("Baseline canceled");
    return 1;
  }
  const adopted = await store.baseline(adopt, `baseline:${by}`);
  output(`Baseline · ${adopted.length} flow(s) active`);
  return 0;
}

async function findFlow(root: string, key: string): Promise<LoadedFlow> {
  const file = (await loadFlowKeys(root)).get(key);
  if (!file)
    throw new LifecycleInputError(`Flow ${key} not found under ${root}; pass its flow key`);
  return loadFlowDocument(file, root);
}

async function replayLocation(root: string, runId: string) {
  const directory = runDirectory(root, runId);
  for (const [path, found] of [
    [join(directory, "report.html"), "isFile"],
    [directory, "isDirectory"],
  ] as const) {
    try {
      if ((await lstat(path))[found]())
        return found === "isFile"
          ? `${path} (or pnpm qa open ${runId})`
          : `${path} (report not generated; pnpm qa open ${runId} opens the run directory)`;
    } catch {
      // The first run may have been recorded on another machine sharing this database.
    }
  }
  return `run ${runId} is not in ${root}/runs; open its report on the machine that ran it`;
}

async function localVerdict(root: string, runId: string) {
  try {
    return (await new FileRunStore(root).getRun(runId))?.result?.verdict;
  } catch {
    return undefined;
  }
}

async function prompt(message: string) {
  const reader = createInterface({ input: stdin, output: stdout });
  try {
    return /^(y|yes)$/i.test((await reader.question(message)).trim());
  } finally {
    reader.close();
  }
}
