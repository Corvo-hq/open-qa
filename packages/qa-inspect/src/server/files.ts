import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
export function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}
export function artifactPath(root: string, path: string) {
  const parts = path.split("/");
  if (
    !parts.length ||
    parts.some((part) => !part || part === "." || part === ".." || /[\\:\0]/.test(part))
  )
    throw new Error("Unsafe QA artifact path");
  return join(resolve(root), ...parts);
}
export class ArtifactReader {
  private root?: Promise<string>;
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = resolve(directory);
  }
  canonicalRoot() {
    return (this.root ??= realpath(this.directory).catch((error: unknown) => {
      this.root = undefined;
      throw error;
    }));
  }
  async open(path: string) {
    const root = await this.canonicalRoot();
    const filename = artifactPath(root, path);
    let directory = root;
    for (const part of path.split("/").slice(0, -1)) {
      directory = join(directory, part);
      const stat = await lstat(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error("Unsafe QA artifact directory");
    }
    const handle = await open(
      filename,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Expected a regular QA artifact");
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  async read(path: string, maxBytes = MAX_ARTIFACT_BYTES) {
    const handle = await this.open(path);
    try {
      const size = (await handle.stat()).size;
      if (size > maxBytes) throw new Error("QA artifact exceeds size limit");
      const data = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(data, offset, size - offset, offset);
        if (!bytesRead) throw new Error("QA artifact was truncated");
        offset += bytesRead;
      }
      return data;
    } finally {
      await handle.close();
    }
  }
}
export function openArtifact(root: string, path: string) {
  return new ArtifactReader(root).open(path);
}
export function readArtifact(root: string, path: string, maxBytes = MAX_ARTIFACT_BYTES) {
  return new ArtifactReader(root).read(path, maxBytes);
}
