import { join } from "node:path";
import type { HttpStageClient } from "../http-stage-client";
import { atomicWrite, ensureDirectory } from "./local-files";
import { e2bOperation, exportDirectory, type QaSandbox } from "./e2b-client";

export function attachE2bArtifacts(client: HttpStageClient, sandbox: QaSandbox): HttpStageClient {
  const flush = client.flushArtifacts;
  client.flushArtifacts = async (request, signal) => {
    if (request.destination.type === "signed-urls") return flush(request, signal);
    const destination = request.destination.path;
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]);
    const response = await flush(
      { destination: { type: "directory", path: exportDirectory } },
      deadline
    );
    let total = 0;
    const names = new Set<string>();
    for (const artifact of response.artifacts) {
      const parts = artifact.path.split("/");
      if (
        !/^(?:manifest\.json|events\.ndjson|(?:views|assets|shots)\/.+)$/.test(artifact.path) ||
        parts.some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            part.includes("\\") ||
            [...part].some((char) => char.charCodeAt(0) < 32)
        ) ||
        names.has(artifact.path) ||
        !Number.isSafeInteger(artifact.bytes) ||
        artifact.bytes < 0 ||
        artifact.bytes > 64 * 1024 * 1024 ||
        (total += artifact.bytes) > 256 * 1024 * 1024 ||
        names.size >= 10_000
      )
        throw new Error("QA_E2B_ARTIFACT_INVALID: unsafe artifact path or size");
      names.add(artifact.path);
    }
    await ensureDirectory(destination);
    for (const artifact of response.artifacts) {
      deadline.throwIfAborted();
      const data = await e2bOperation("QA_E2B_ARTIFACT_FAILED", async () => {
        const stream = await sandbox.read(`${exportDirectory}/${artifact.path}`, deadline);
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        const abort = () => {
          void reader.cancel().catch(() => {});
        };
        deadline.addEventListener("abort", abort, { once: true });
        try {
          while (true) {
            deadline.throwIfAborted();
            const chunk = await reader.read();
            deadline.throwIfAborted();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > artifact.bytes) throw new Error("Artifact exceeds declared size");
            chunks.push(chunk.value);
          }
          if (bytes !== artifact.bytes) throw new Error("Artifact size mismatch");
          return Buffer.concat(chunks);
        } finally {
          deadline.removeEventListener("abort", abort);
          await reader.cancel();
          reader.releaseLock();
        }
      });
      const directories = artifact.path.split("/").slice(0, -1);
      for (let i = 1; i <= directories.length; i++)
        await ensureDirectory(join(destination, ...directories.slice(0, i)));
      await atomicWrite(join(destination, artifact.path), data);
    }
    return response;
  };
  return client;
}
