import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { checkWrapper, wrapperScript } from "./wrapper";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "qa-wrapper-"));
  roots.push(root);
  return root;
}
it("launches Node paths containing spaces, quotes and shell metacharacters", async () => {
  const root = await directory();
  const nodeDirectory = join(root, "node's $runtime with spaces");
  await mkdir(nodeDirectory);
  const nodePath = join(nodeDirectory, "node");
  await symlink(process.execPath, nodePath);
  const wrapper = join(root, "codex");
  await writeFile(wrapper, wrapperScript(nodePath), { mode: 0o700 });
  // The probe must reach Node without importing the supervisor or starting a CLI.
  await expect(checkWrapper(wrapper, {})).resolves.toBeUndefined();
});
it("explains execution denial on the temporary filesystem before running a turn", async () => {
  const root = await directory();
  const wrapper = join(root, "codex");
  // A non-executable file produces the same spawn EACCES as a noexec mount.
  await writeFile(wrapper, wrapperScript(process.execPath), { mode: 0o600 });
  await expect(checkWrapper(wrapper, {})).rejects.toThrow(
    "Codex QA cannot execute its temporary wrapper; set TMPDIR to a writable directory on an executable filesystem and check execute permissions (noexec mounts are unsupported)"
  );
});
it("preserves other startup failures", async () => {
  const root = await directory();
  await expect(checkWrapper(join(root, "missing"), {})).rejects.toMatchObject({ code: "ENOENT" });
});
