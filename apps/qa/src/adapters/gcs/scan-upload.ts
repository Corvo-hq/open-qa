import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { SecretRedactor } from "@corvo/qa-engine";
import type { Artifact } from "@corvo/qa-engine/protocol";
import { scanRunArtifacts } from "../../artifact-scan";

export async function scanUpload(
  runId: string,
  artifacts: Artifact[],
  redactor: SecretRedactor,
  scratch: string,
  read: (artifact: Artifact) => Promise<Uint8Array>
) {
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(scratch, "gcs-scan-"));
  try {
    let bytes = 0;
    for (const artifact of artifacts) {
      const data = await read(artifact);
      bytes += data.length;
      if (
        data.length !== artifact.bytes ||
        data.length > 64 * 1024 * 1024 ||
        bytes > 256 * 1024 * 1024
      )
        throw new Error("Artifact scan byte limit");
      const path = join(root, "runs", runId, artifact.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, data, { mode: 0o600, flag: "wx" });
    }
    await mkdir(join(root, "runs", runId), { recursive: true, mode: 0o700 });
    return await scanRunArtifacts(root, runId, redactor);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
