import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { FileStudioAdapter } from "./file-adapter";
import { readSafeFile, readProject } from "./files.mjs";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await mkdtemp(path.join(process.cwd(), ".fixture-"));
  dirs.push(dir);
  await writeFile(path.join(dir, "config.yaml"), "projectId: project-a\nsecret: SENTINEL\n");
  return dir;
}
it("allows only trusted scope, returns safe metadata, and does not execute source files", async () => {
  const dir = await fixture();
  await writeFile(path.join(dir, "evil.flow.ts"), "throw new Error('never execute');");
  const adapter = new FileStudioAdapter(dir, "project-a");
  const result = await adapter.overview({ principal: "local-owner", projectId: "project-a" });
  expect(result).toMatchObject({ kind: "success", data: { hasRuns: false, settings: [] } });
  expect(JSON.stringify(result)).not.toContain("SENTINEL");
  await expect(
    adapter.overview({ principal: "local-owner", projectId: "project-b" })
  ).rejects.toThrow();
  await expect(
    adapter.overview({ principal: "forged" as "local-owner", projectId: "project-a" })
  ).rejects.toThrow();
  await mkdir(path.join(dir, "runs", "run-a"), { recursive: true });
  expect(
    await adapter.overview({ principal: "local-owner", projectId: "project-a" })
  ).toMatchObject({ data: { hasRuns: true } });
});
it("rejects traversal, links including parents, oversized files and corrupt config", async () => {
  const dir = await fixture();
  await symlink(path.join(dir, "config.yaml"), path.join(dir, "linked.yaml"));
  await symlink(dir, path.join(dir, "linked"));
  for (const file of ["../config.yaml", "linked.yaml", "linked/config.yaml", "/etc/passwd"])
    await expect(readSafeFile(dir, file)).rejects.toThrow();
  await expect(readSafeFile(dir, "config.yaml", 4)).rejects.toThrow();
  await writeFile(path.join(dir, "config.yaml"), "projectId: [broken");
  expect(
    await new FileStudioAdapter(dir, "project-a").overview({
      principal: "local-owner",
      projectId: "project-a",
    })
  ).toMatchObject({ kind: "error" });
});

it("canonicalizes the selected root once and permits linked ancestors", async () => {
  const dir = await fixture();
  const link = `${dir}-alias`;
  dirs.push(link);
  const parentLink = `${dir}-parent`;
  dirs.push(parentLink);
  await symlink(path.dirname(dir), parentLink);
  await symlink(dir, link);
  const root = await readProject(path.join(parentLink, path.basename(dir)));
  expect(await readProject(link)).toEqual(root);
  expect(root.qaRoot).toBe(dir);
  expect(root.projectId).toBe("project-a");
  const result = await new FileStudioAdapter(root.qaRoot, root.projectId).overview({
    principal: "local-owner",
    projectId: root.projectId,
  });
  expect(result).toMatchObject({ kind: "success", data: { hasRuns: false } });
  await symlink(dir, path.join(dir, "runs"));
  expect(
    await new FileStudioAdapter(root.qaRoot, root.projectId).overview({
      principal: "local-owner",
      projectId: root.projectId,
    })
  ).toMatchObject({ kind: "error" });
});
it("distinguishes linked config from missing project identity", async () => {
  const dir = await fixture();
  await writeFile(path.join(dir, "config.yaml"), "targets: {}\n");
  await expect(readProject(dir)).rejects.toThrow("persistent projectId");
  await rm(path.join(dir, "config.yaml"));
  await symlink("missing.yaml", path.join(dir, "config.yaml"));
  await expect(readProject(dir)).rejects.toThrow(/linked/i);
});

it("keeps the canonical root boundary on later adapter reads", async () => {
  const dir = await fixture();
  const project = await readProject(dir);
  const other = await fixture();
  await rm(dir, { recursive: true });
  await symlink(other, dir);
  expect(
    await new FileStudioAdapter(project.qaRoot, project.projectId).overview({
      principal: "local-owner",
      projectId: project.projectId,
    })
  ).toMatchObject({ kind: "error" });
});
