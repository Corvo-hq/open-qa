import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { loadPersonas } from "./personas";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-persona-"));
  roots.push(root);
  return root;
}
it("loads five builtins and project overrides", async () => {
  const root = await fixture();
  const names = ["default", "impatient", "multi-tab", "newcomer", "keyboard"];
  const builtins = await loadPersonas(root, names);
  expect(Object.keys(builtins)).toEqual(names);
  expect(builtins.impatient).toMatch(/repeatedly/);
  await mkdir(join(root, "personas"));
  await writeFile(
    join(root, "personas/impatient.md"),
    "Use repeated clicks within the current step."
  );
  expect((await loadPersonas(root, ["impatient"])).impatient).toContain("current step");
});
it("rejects unknown, empty, traversal and symlinked personas", async () => {
  const root = await fixture();
  await expect(loadPersonas(root, ["unknown"])).rejects.toThrow(/Unknown persona/);
  await expect(loadPersonas(root, ["../qa"])).rejects.toThrow(/Invalid persona/);
  await mkdir(join(root, "personas"));
  await writeFile(join(root, "personas/empty.md"), "   ");
  await expect(loadPersonas(root, ["empty"])).rejects.toThrow(/empty/);
  await symlink(join(root, "personas/empty.md"), join(root, "personas/linked.md"));
  await expect(loadPersonas(root, ["linked"])).rejects.toThrow(/symlink/);
  await rm(join(root, "personas"), { recursive: true });
  await symlink(root, join(root, "personas"));
  await expect(loadPersonas(root, ["default"])).rejects.toThrow(/symlink/);
});

it("accepts 16 KiB and rejects larger personas by byte size", async () => {
  const root = await fixture();
  await mkdir(join(root, "personas"));
  const text = "é".repeat(8192);
  await writeFile(join(root, "personas/boundary.md"), text);
  expect((await loadPersonas(root, ["boundary"])).boundary).toBe(text);
  await writeFile(join(root, "personas/large.md"), `${text}x`);
  await expect(loadPersonas(root, ["large"])).rejects.toThrow(/16384 bytes/);
});

it("rejects directories and FIFOs without blocking", async () => {
  const root = await fixture();
  await mkdir(join(root, "personas/directory.md"), { recursive: true });
  await expect(loadPersonas(root, ["directory"])).rejects.toThrow(/regular file/);
  execFileSync("mkfifo", [join(root, "personas/pipe.md")]);
  await expect(loadPersonas(root, ["pipe"])).rejects.toThrow(/regular file/);
});
