import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { resolve } from "node:path";
import { z } from "zod";
import { classificationMetrics } from "@corvo/qa-engine";
import {
  classificationPatchSchema,
  failureCategorySchema,
  classificationRecordSchema,
  serverIdSchema,
} from "@corvo/qa-engine/protocol";
import { FileRunStore } from "./adapters/file-run-store";
import { QaRemoteClient, type RemoteOptions } from "./remote-command";

export async function classifyCommand(
  runId: string,
  category: string,
  options: RemoteOptions & { root?: string; remote?: boolean; reason: string },
  deps: { output?: (line: string) => void; client?: QaRemoteClient } = {}
) {
  serverIdSchema.parse(runId);
  const input = classificationPatchSchema.parse({ category, reason: options.reason });
  const result = options.remote
    ? await (deps.client ?? new QaRemoteClient(options)).call(
        `/runs/${runId}/classification`,
        "PATCH",
        input
      )
    : await new FileRunStore(resolve(options.root ?? ".qa")).labelClassification(runId, {
        ...input,
        modifiedBy: userInfo().username,
      });
  const record = classificationRecordSchema.parse(result);
  (deps.output ?? console.log)(
    `${runId}: ${record.classification?.category} (${record.labels.length} human label(s))`
  );
  return 0;
}
const corpusSchema = z
  .array(
    z.strictObject({
      runId: serverIdSchema,
      category: failureCategorySchema,
      reason: z.string().trim().min(1).max(2000).optional(),
      labeledBy: z.array(z.string().trim().min(1).max(512)).min(2).optional(),
    })
  )
  .min(1)
  .max(10_000);
export async function classificationEvalCommand(
  file: string,
  options: { root?: string },
  deps: { output?: (line: string) => void } = {}
) {
  const data = await readFile(file, "utf8");
  if (Buffer.byteLength(data) > 2_000_000)
    throw new Error("Classification corpus exceeds size limit");
  const labels = corpusSchema.parse(JSON.parse(data));
  if (new Set(labels.map((row) => row.runId)).size !== labels.length)
    throw new Error("Duplicate labeled run IDs");
  const store = new FileRunStore(resolve(options.root ?? ".qa"));
  const rows = [];
  const missing: string[] = [];
  for (const label of labels) {
    const record = await store.getClassification(label.runId);
    // Never score human overrides against themselves: retain the original prediction.
    const prediction = record?.labels.length ? record.labels[0]?.predicted : record?.classification;
    if (!prediction || prediction.source === "human") missing.push(label.runId);
    else rows.push({ expected: label.category, predicted: prediction.category });
  }
  const metrics = classificationMetrics(rows);
  const coverage =
    labels.length >= 30 &&
    labels.filter((row) => row.category === "product-bug").length >= 6 &&
    ["test-case", "env", "flaky", "agent"].every(
      (category) => labels.filter((row) => row.category === category).length >= 4
    ) &&
    !missing.length;
  const passed =
    coverage &&
    metrics["product-bug"].precision !== null &&
    metrics["product-bug"].precision >= 0.8;
  (deps.output ?? console.log)(
    JSON.stringify(
      { labeled: labels.length, evaluated: rows.length, missing, metrics, coverage, passed },
      null,
      2
    )
  );
  return passed ? 0 : 1;
}
