import { resolve } from "node:path";
import { loadConfig } from "./flow-loader";
import { FileRunStore } from "./adapters/file-run-store";
import { createQaE2bClient, type QaE2bClient } from "./adapters/e2b-client";
import { pruneQaSandboxes } from "./adapters/e2b-prune";

export async function sandboxesPruneCommand(
  options: { root?: string; dryRun?: boolean },
  adapters: { client?: QaE2bClient; output?: (line: string) => void; env?: NodeJS.ProcessEnv } = {}
) {
  const root = resolve(options.root ?? ".qa");
  const config = await loadConfig(root);
  if (!config.projectId) throw new Error("QA sandbox pruning requires config.projectId");
  const env = adapters.env ?? process.env;
  const client = adapters.client ?? createQaE2bClient(env.QA_E2B_API_KEY ?? "");
  const store = new FileRunStore(root);
  const result = await pruneQaSandboxes({
    client,
    projectId: config.projectId,
    dryRun: options.dryRun,
    isFinished: async (id, batchId) => {
      const run = await store.getRun(id);
      return !!run?.result && run.run.metadata?.batchId === batchId;
    },
  });
  (adapters.output ?? console.log)(
    `QA sandboxes: inspected=${result.inspected} eligible=${result.eligible} killed=${result.killed} skipped=${result.skipped} failed=${result.failed}${options.dryRun ? " (dry run)" : ""}`
  );
  return result.failed ? 1 : 0;
}
