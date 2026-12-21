import { readdir } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { SecretRedactor } from "@corvo/qa-engine";
import { assertDirectory } from "./adapters/local-files";
import { FileRunStore } from "./adapters/file-run-store";
import { artifactScanSchema, scanRunArtifacts } from "./artifact-scan";

class RescanRequired extends Error {}

export async function verifyScannedFiles(
  root: string,
  id: string,
  files: Record<string, string>,
  redactor: SecretRedactor,
  findingsSha256: string | undefined
) {
  if (!findingsSha256)
    throw new RescanRequired("Missing findings digest. Rerun this flow before publishing");
  const current = await scanRunArtifacts(root, id, redactor);
  if (current.findingsSha256 !== findingsSha256)
    throw new RescanRequired("Findings changed. Rerun this flow before publishing");
  if (current.status !== "passed" || !isDeepStrictEqual(current.files, files))
    throw new Error("Artifact scan no longer matches run files");
}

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
      await verifyScannedFiles(
        root,
        entry.name,
        receipt.data.files,
        redactor,
        receipt.data.findingsSha256
      );
    }
  } catch (error) {
    if (error instanceof RescanRequired) throw error;
    // eslint-disable-next-line preserve-caught-error -- Underlying file errors can expose private artifact names.
    throw new Error("Artifact publication check failed; upload blocked");
  }
}
