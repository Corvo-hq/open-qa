import { ArtifactReader } from "./files";

/** Only run-local PNG evidence may be embedded in reports or served by Studio. */
export async function readHealShot(root: string, runId: string, path: string) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runId) ||
    !/^shots\/[a-zA-Z0-9_-]+\.png$/.test(path)
  )
    throw new Error("Screenshot unavailable");
  const bytes = await new ArtifactReader(root).read(`runs/${runId}/stage/${path}`, 4 * 1024 * 1024);
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    throw new Error("Screenshot unavailable");
  return bytes;
}
