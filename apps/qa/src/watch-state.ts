import { screenAccessSchema, type ScreenAccess } from "./screen-url";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import {
  atomicWrite,
  ensureDirectory,
  assertDirectory,
  runDirectory,
  noFollowRead,
  assertRegularFile,
  hasCode,
} from "./adapters/local-files";
import { readFile } from "node:fs/promises";

function path(root: string, id: string) {
  runDirectory(root, id); // Validate the same opaque ID as the run store.
  return join(root, ".watch", `${id}.json`);
}
export async function writeWatchState(root: string, id: string, access: ScreenAccess) {
  screenAccessSchema.parse(access);
  await assertDirectory(root);
  await ensureDirectory(join(root, ".watch"));
  await atomicWrite(path(root, id), JSON.stringify(access));
}
export async function readWatchState(root: string, id: string): Promise<ScreenAccess | undefined> {
  const file = path(root, id);
  try {
    await assertDirectory(root);
    await assertDirectory(join(root, ".watch"));
    await assertRegularFile(file);
    const value: unknown = JSON.parse(
      await readFile(file, { encoding: "utf8", flag: noFollowRead })
    );
    const result = screenAccessSchema.safeParse(value);
    return result.success ? result.data : undefined;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    // eslint-disable-next-line preserve-caught-error -- Input/parser errors can contain the private screen capability.
    throw new Error("Cannot read private screen access");
  }
}
export async function removeWatchState(root: string, id: string) {
  try {
    await assertDirectory(root);
    await assertDirectory(join(root, ".watch"));
    await unlink(path(root, id));
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}
