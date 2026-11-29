import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { artifactSchema, type Artifact } from "@corvo/qa-engine/protocol";
import type { ArtifactStore } from "@corvo/qa-engine";
import {
  assertRegularFile,
  atomicWrite,
  ensureDirectory,
  noFollowRead,
  runDirectory,
} from "./local-files.ts";
import { FileRunStore } from "./file-run-store";
import { artifactScanSchema } from "../artifact-scan";

export class DirArtifactStore implements ArtifactStore {
  private readonly qaRoot: string;
  constructor(qaRoot = ".qa") {
    this.qaRoot = resolve(qaRoot);
  }

  async put(runId: string, artifact: Artifact, data: Uint8Array): Promise<void> {
    artifactSchema.parse(artifact);
    if (artifact.bytes !== data.byteLength)
      throw new Error("Artifact byte count does not match data");
    const file = await this.path(runId, artifact.path);
    await atomicWrite(file, data);
  }

  async signedUrl(runId: string, path: string, _expiresInMs: number): Promise<string> {
    const file = await this.path(runId, path);
    await assertRegularFile(file);
    const run = await new FileRunStore(this.qaRoot).getRun(runId);
    const scan = artifactScanSchema.safeParse(run?.run.metadata?.artifactScan);
    if (!scan.success || scan.data.status !== "passed" || !scan.data.files[path])
      throw new Error("Artifact sharing blocked: run has no passing secret scan");
    const handle = await open(file, noFollowRead);
    try {
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest("hex") !== scan.data.files[path])
        throw new Error("Artifact sharing blocked: artifact changed after secret scan");
    } finally {
      await handle.close();
    }
    return pathToFileURL(file).href;
  }

  private async path(runId: string, path: string): Promise<string> {
    const parts = path.split("/");
    if (
      parts.some((part) => !part || part === "." || part === ".." || part.startsWith(".tmp-")) ||
      /[\\:]/.test(path) ||
      [...path].some((character) => character.charCodeAt(0) < 32)
    )
      throw new Error("Invalid artifact path: use a relative path inside the run directory");
    if (["run.json", "events.ndjson"].includes(parts[0]!))
      throw new Error("Artifact path is reserved for the run store");
    let directory = runDirectory(this.qaRoot, runId);
    await ensureDirectory(this.qaRoot);
    await ensureDirectory(join(this.qaRoot, "runs"));
    await ensureDirectory(directory);
    for (const part of parts.slice(0, -1)) {
      directory = join(directory, part);
      await ensureDirectory(directory);
    }
    return join(directory, parts.at(-1)!);
  }
}
