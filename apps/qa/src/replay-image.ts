import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DirArtifactStore } from "./adapters/dir-artifact-store";
import { FileRunStore } from "./adapters/file-run-store";
import { noFollowRead } from "./adapters/local-files";
import { artifactScanSchema } from "./artifact-scan";

// A missing, modified, unscanned or unsafe source image disables pixel fallback.
export async function loadReplayImage(
  root: string,
  runId: string,
  crop: string
): Promise<string | undefined> {
  if (!/^shots\/[a-f0-9-]{36}-target\.png$/.test(crop)) return undefined;
  try {
    const path = `stage/${crop}`;
    const url = await new DirArtifactStore(root).signedUrl(runId, path, 1000);
    const scan = artifactScanSchema.parse(
      (await new FileRunStore(root).getRun(runId))?.run.metadata?.artifactScan
    );
    const file = await open(fileURLToPath(url), noFollowRead);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 196608) return undefined;
      const data = Buffer.alloc(196609);
      const { bytesRead } = await file.read(data, 0, data.length, 0);
      if (bytesRead !== stat.size) return undefined;
      const buffer = data.subarray(0, bytesRead);
      if (createHash("sha256").update(buffer).digest("hex") !== scan.files[path]) return undefined;
      return buffer.toString("base64");
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}
