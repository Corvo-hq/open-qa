import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import {
  classificationMetrics,
  ClassificationRegistryError,
  loadClassificationRegistry,
} from "@corvo/qa-engine";
import {
  classificationPatchSchema,
  classificationIdSchema,
  classificationRecordSchema,
  serverIdSchema,
  taxonomyIdentitySchema,
} from "@corvo/qa-engine/protocol";
import { FileRunReader, readClassificationHistory } from "@corvo/qa-inspect/server";
import { FileRunStore } from "./adapters/file-run-store";
import { loadConfig } from "./flow-loader";
import { QaRemoteClient, type RemoteOptions } from "./remote-command";

type Options = RemoteOptions & { root?: string; remote?: boolean };
type Output = { output?: (line: string) => void };
type RemoteDeps = Output & { client?: QaRemoteClient };

async function localStore(options: Options) {
  const root = resolve(options.root ?? ".qa");
  const configured = (await loadConfig(root)).projectId;
  const selected = options.project ?? process.env.QA_PROJECT_ID;
  if (options.project && configured && options.project !== configured)
    throw new ClassificationRegistryError("Selected project does not match the local QA directory");
  return new FileRunStore(
    root,
    loadClassificationRegistry().forProject(configured ?? selected ?? "local")
  );
}

export async function classifyCommand(
  runId: string,
  category: string,
  options: Options & { reason: string; taxonomyVersion?: string },
  deps: RemoteDeps = {}
) {
  serverIdSchema.parse(runId);
  const store = options.remote ? undefined : await localStore(options);
  const project =
    store?.classificationScope.project ?? options.project ?? process.env.QA_PROJECT_ID;
  const input = classificationPatchSchema.parse({
    category,
    reason: options.reason,
    ...(options.taxonomyVersion && { taxonomy: { project, version: options.taxonomyVersion } }),
  });
  const result = store
    ? await store.labelClassification(runId, { ...input, modifiedBy: userInfo().username })
    : await (deps.client ?? new QaRemoteClient(options)).call(
        `/runs/${runId}/classification`,
        "PATCH",
        input
      );
  const record = classificationRecordSchema.parse(result);
  (deps.output ?? console.log)(
    `${runId}: ${record.classification?.category} (${record.labels.length} human label(s))`
  );
  return 0;
}

export async function classificationShowCommand(
  runId: string,
  options: Options,
  deps: RemoteDeps = {}
) {
  serverIdSchema.parse(runId);
  let history;
  if (options.remote) {
    const raw = await (deps.client ?? new QaRemoteClient(options)).call(
      `/runs/${runId}/classification`
    );
    const record = classificationRecordSchema.parse(raw);
    history = readClassificationHistory(
      record.classification,
      record.labels,
      options.project ?? process.env.QA_PROJECT_ID
    );
  } else {
    const root = resolve(options.root ?? ".qa");
    const project =
      (await loadConfig(root)).projectId ?? options.project ?? process.env.QA_PROJECT_ID;
    ({ classificationHistory: history } = await new FileRunReader(root, project).readMetadata(
      runId
    ));
  }
  (deps.output ?? console.log)(JSON.stringify(history, null, 2));
  return 0;
}

const corpusRowSchema = z.strictObject({
  runId: serverIdSchema,
  category: classificationIdSchema,
  reason: z.string().trim().min(1).max(2000).optional(),
  labeledBy: z.array(z.string().trim().min(1).max(512)).min(2).optional(),
});

async function readLabels(file: string) {
  const data = await readFile(file, "utf8");
  if (Buffer.byteLength(data) > 2_000_000)
    throw new Error("Classification corpus exceeds size limit");
  return JSON.parse(data) as unknown;
}

function requireUniqueRuns(labels: readonly { runId: string }[]) {
  if (new Set(labels.map((row) => row.runId)).size !== labels.length)
    throw new Error("Duplicate labeled run IDs");
}

const importSchema = z.strictObject({
  taxonomy: taxonomyIdentitySchema,
  labels: z
    .array(classificationPatchSchema.omit({ taxonomy: true }).extend({ runId: serverIdSchema }))
    .min(1)
    .max(10_000),
});

export async function classificationImportCommand(
  file: string,
  options: Options,
  deps: Output = {}
) {
  const { taxonomy, labels } = importSchema.parse(await readLabels(file));
  requireUniqueRuns(labels);
  const store = await localStore(options);
  for (const { category } of labels) store.classificationScope.requireCategory(category, taxonomy);
  for (const { runId } of labels) {
    const run = await store.getRun(runId);
    if (run?.result?.verdict !== "failed" && run?.result?.verdict !== "error")
      throw new Error(`Only failed/error runs can be classified: ${runId}`);
    store.assertClassificationProject(run);
  }
  const modifiedBy = userInfo().username;
  for (const { runId, ...label } of labels)
    await store.labelClassification(runId, { ...label, taxonomy, modifiedBy });
  (deps.output ?? console.log)(`Imported ${labels.length} human label(s)`);
  return 0;
}

const corpusSchema = z.array(corpusRowSchema).min(1).max(10_000);
const versionedCorpusSchema = z.strictObject({
  taxonomy: taxonomyIdentitySchema,
  labels: corpusSchema,
});

export async function classificationEvalCommand(file: string, options: Options, deps: Output = {}) {
  const raw = await readLabels(file);
  const { labels, taxonomy } = Array.isArray(raw)
    ? { labels: corpusSchema.parse(raw), taxonomy: undefined }
    : versionedCorpusSchema.parse(raw);
  requireUniqueRuns(labels);
  const store = await localStore(options);
  const { classificationScope: scope } = store;
  for (const { category } of labels) scope.requireCategory(category, taxonomy);
  const rows = [];
  const missing: string[] = [];
  for (const label of labels) {
    const record = await store.getClassification(label.runId);
    // Evaluate the original result even after an audited correction.
    const prediction = record?.labels.length ? record.labels[0]?.predicted : record?.classification;
    if (
      !prediction ||
      prediction.source === "human" ||
      (prediction.taxonomy &&
        (prediction.taxonomy.project !== scope.project ||
          prediction.taxonomy.version !== scope.current.version))
    )
      missing.push(label.runId);
    else rows.push({ expected: label.category, predicted: prediction.category });
  }
  const metrics = classificationMetrics(rows, scope);
  const categories = scope.current.categories.filter(({ retired }) => !retired);
  const coverage =
    labels.length >= scope.current.minEvaluationSamples &&
    categories.every(
      ({ id, evaluation }) =>
        !evaluation || labels.filter((row) => row.category === id).length >= evaluation.minSamples
    ) &&
    !missing.length;
  const passed =
    coverage &&
    categories.every(({ id, evaluation }) => {
      const floor = evaluation?.minPrecision;
      const precision = metrics[id].precision;
      return floor === undefined || (precision !== null && precision >= floor);
    });
  (deps.output ?? console.log)(
    JSON.stringify(
      {
        taxonomy: { project: scope.project, version: scope.current.version },
        labeled: labels.length,
        evaluated: rows.length,
        missing,
        metrics,
        coverage,
        passed,
      },
      null,
      2
    )
  );
  return passed ? 0 : 1;
}
