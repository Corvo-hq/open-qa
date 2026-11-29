import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { SecretRedactor } from "@corvo/qa-engine";
import { assertDirectory } from "./adapters/local-files";
import { FileRunStore } from "./adapters/file-run-store";
import { artifactScanSchema, scanRunArtifacts } from "./artifact-scan";

// Called immediately before CI uploads the directory, independently of the run exit code.
export async function assertPublishableRuns(
  root: string,
  secrets: Iterable<string>
): Promise<void> {
  try {
    const redactor = new SecretRedactor();
    redactor.add(secrets);
    const store = new FileRunStore(root);
    await assertDirectory(root);
    await assertDirectory(join(root, "runs"));
    for (const entry of await readdir(join(root, "runs"), { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("Symbolic run directory");
      if (!entry.isDirectory()) continue;
      const run = await store.getRun(entry.name);
      const receipt = artifactScanSchema.safeParse(run?.run.metadata?.artifactScan);
      if (!receipt.success || receipt.data.status !== "passed")
        throw new Error("Missing passing secret scan");
      const current = await scanRunArtifacts(root, entry.name, redactor);
      if (
        current.status !== "passed" ||
        JSON.stringify(current.files) !== JSON.stringify(receipt.data.files)
      )
        throw new Error("Artifact scan no longer matches run files");
    }
  } catch {
    throw new Error("Artifact publication check failed; upload blocked");
  }
}
