import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
export function writeAtomic(path: string, data: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, data, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}
export function viewDirectory(view: string) {
  return `views/${/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(view) ? view : sha256(view)}`;
}
