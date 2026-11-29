import { z } from "zod";
import { qaId } from "./e2b-executor";
import { e2bOperation, type QaE2bClient } from "./e2b-client";

const ownership = z.object({
  owner: z.literal("open-qa"),
  schema: z.literal("2"),
  projectId: qaId,
  runId: qaId,
  batchId: qaId,
  template: z.string().regex(/^open-qa-stage-[sml]:[a-f0-9]{20}$/),
  expiresAt: z
    .string()
    .regex(/^\d{1,16}$/)
    .transform(Number)
    .pipe(z.number().int().positive().safe()),
});
export async function pruneQaSandboxes(options: {
  client: QaE2bClient;
  projectId: string;
  isFinished: (runId: string, batchId: string) => Promise<boolean>;
  dryRun?: boolean;
}) {
  if (!qaId.safeParse(options.projectId).success) throw new Error("Invalid QA project ID");
  const result = { inspected: 0, eligible: 0, killed: 0, skipped: 0, failed: 0 };
  for await (const sandbox of options.client.list(options.projectId)) {
    result.inspected++;
    const parsed = ownership.safeParse(sandbox.metadata);
    if (
      !parsed.success ||
      parsed.data.projectId !== options.projectId ||
      !qaId.safeParse(sandbox.id).success
    ) {
      result.skipped++;
      continue;
    }
    const meta = parsed.data;
    try {
      // Creation-host timestamps cannot prove another host's run has stopped.
      // Unknown orphans expire at the provider; only trusted terminal state allows early kill.
      if (!(await options.isFinished(meta.runId, meta.batchId))) {
        result.skipped++;
        continue;
      }
      result.eligible++;
      if (!options.dryRun) {
        await e2bOperation("QA_E2B_KILL_FAILED", () => options.client.kill(sandbox.id));
        result.killed++;
      }
    } catch {
      result.failed++;
    }
  }
  return result;
}
