import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const digest = (data) => createHash("sha256").update(data).digest("hex");

export class DiskObjects {
  constructor(root) {
    this.root = path.resolve(root);
  }
  file(key) {
    return path.join(this.root, digest(key));
  }
  async putImmutable(key, data) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.root, `.pending-${randomUUID()}`);
    await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
    try {
      try {
        await link(temporary, this.file(key));
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (!(await this.read(key)).equals(Buffer.from(data)))
          throw new Error("Immutable object conflict", { cause: error });
      }
    } finally {
      await unlink(temporary);
    }
  }
  read(key) {
    return readFile(this.file(key));
  }
  async remove(key) {
    try {
      await unlink(this.file(key));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}
