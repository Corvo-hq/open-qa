import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import type { Artifact } from "@corvo/qa-engine/protocol";
import { StageError } from "./drivers";

function invalid() {
  return new StageError(400, "unsafe_artifact", "Invalid signed artifact inventory");
}
function capture(source: string) {
  const files = new Map<string, Buffer>();
  let total = 0;
  function collect(path: string) {
    const full = join(source, path);
    let stat;
    try {
      stat = lstatSync(full);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
      throw invalid();
    }
    if (stat.isSymbolicLink()) throw invalid();
    if (stat.isDirectory()) {
      for (const name of readdirSync(full).sort()) collect(`${path}/${name}`);
    } else if (stat.isFile() && !path.endsWith(".tmp")) {
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(path) ||
        path.split("/").some((p) => p.startsWith("."))
      )
        throw invalid();
      if (
        stat.size > 64 * 1024 * 1024 ||
        total + stat.size > 256 * 1024 * 1024 ||
        files.size >= 10000
      )
        throw invalid();
      const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (!fstatSync(fd).isFile()) throw invalid();
        const data = readFileSync(fd);
        total += data.length;
        if (data.length > 64 * 1024 * 1024 || total > 256 * 1024 * 1024) throw invalid();
        files.set(path, data);
      } finally {
        closeSync(fd);
      }
    } else if (!stat.isFile()) throw invalid();
  }
  // Capture synchronously so recording callbacks cannot mutate this snapshot during PUTs.
  for (const name of ["manifest.json", "events.ndjson", "views", "assets", "shots", "evidence"])
    collect(name);
  return files;
}
function inventory(files: ReadonlyMap<string, Buffer>): Artifact[] {
  return [...files].map(([path, data]) => ({
    path,
    bytes: data.length,
    contentType: path.endsWith(".gz")
      ? "application/gzip"
      : path.endsWith(".json")
        ? "application/json"
        : path.endsWith(".ndjson")
          ? "application/x-ndjson"
          : path.endsWith(".png")
            ? "image/png"
            : "application/octet-stream",
  }));
}
export class SignedArtifactSnapshots {
  private current?: { id: string; files: Map<string, Buffer> };
  private uploading = false;
  clear() {
    this.current = undefined;
  }
  prepare(source: string) {
    if (this.uploading)
      throw new StageError(409, "upload_in_progress", "Signed artifact upload in progress");
    this.current = undefined;
    this.current = { id: randomUUID(), files: capture(source) };
    return { snapshot: this.current.id, artifacts: inventory(this.current.files) };
  }
  async upload(
    snapshot: string | undefined,
    urls: Record<string, string>,
    signal: AbortSignal,
    send: typeof fetch = fetch
  ) {
    const current = this.current;
    if (!snapshot || current?.id !== snapshot)
      throw new StageError(409, "snapshot_unavailable", "Signed artifact snapshot unavailable");
    if (this.uploading)
      throw new StageError(409, "upload_in_progress", "Signed artifact upload in progress");
    const files = current.files;
    const entries = Object.entries(urls);
    if (entries.length && entries.length !== files.size) throw invalid();
    for (const [path, url] of entries) {
      if (!files.has(path)) throw invalid();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw invalid();
      }
      if (
        parsed.protocol !== "https:" ||
        parsed.hostname !== "storage.googleapis.com" ||
        parsed.port ||
        parsed.username ||
        parsed.password ||
        parsed.hash ||
        !/^\/[a-z0-9._-]+\/open-qa-runs\//.test(parsed.pathname)
      )
        throw invalid();
    }

    this.uploading = true;
    try {
      for (const [path, url] of entries) {
        let response: Response;
        try {
          signal.throwIfAborted();
          response = await send(url, {
            method: "PUT",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
            headers: {
              "Content-Type": "application/octet-stream",
              "Cache-Control": "private, no-store",
              "x-goog-if-generation-match": "0",
            },
            body: new Uint8Array(files.get(path)!),
          });
          await response.body?.cancel();
        } catch {
          throw new StageError(502, "upload_failed", "Signed artifact upload failed");
        }
        // A retry can encounter an existing immutable object. The conductor must verify
        // its bytes and scan receipt before committing any artifact index.
        if (!response.ok && response.status !== 412)
          throw new StageError(
            response.status === 403 ? 403 : 502,
            "upload_failed",
            "Signed artifact upload failed"
          );
      }

      return { snapshot, artifacts: inventory(files) };
    } finally {
      this.uploading = false;
    }
  }
}
