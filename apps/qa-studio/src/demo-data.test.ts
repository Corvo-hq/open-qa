import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile, cp, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FileRunReader, ReplayReader } from "@corvo/qa-inspect/server";
const execute = promisify(execFile);
it("creates a labelled offline demo with five scenarios and refuses to overwrite a project", async () => {
  const parent = await mkdtemp(join(process.cwd(), ".next-demo-test-"));
  const root = join(parent, "demo");
  try {
    await execute(process.execPath, ["scripts/demo-data.mjs", root], {
      env: { NODE_ENV: "test", PATH: process.env.PATH },
    });
    const reader = new FileRunReader(root);
    expect((await reader.listRuns()).runs).toHaveLength(5);
    const known = (await reader.readRun("demo-heal-known")).projection;
    const unknown = (await reader.readRun("demo-heal-unknown")).projection;
    expect(known.heals[0]).toMatchObject({
      runtime: "pi",
      modelAccess: "env",
      cache: "pending",
      version: 2,
    });
    expect(known.usage).toMatchObject({
      costUsd: 0.006508,
      cacheReadTokens: 720,
      cacheWriteTokens: 0,
    });
    expect(unknown.usage).toMatchObject({ costUnknown: true, costUsd: 0.002 });
    expect((await reader.readRun("demo-passed")).projection.duration).toBeNull();
    expect(
      (await new ReplayReader(root, "runs/demo-single/stage/").manifest())?.views
    ).toHaveLength(1);
    expect((await new ReplayReader(root, "runs/demo-multi/stage/").manifest())?.views).toHaveLength(
      4
    );
    for (const { run } of (await reader.listRuns()).runs) expect(run.flow).toMatch(/^Demo /);
    await writeFile(join(root, "sentinel"), "keep");
    await expect(execute(process.execPath, ["scripts/demo-data.mjs", root])).rejects.toThrow();
    expect(await readFile(join(root, "sentinel"), "utf8")).toBe("keep");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

it("removes its partial destination when fixture generation fails and explains why", async () => {
  const parent = await mkdtemp(join(process.cwd(), ".next-demo-test-"));
  const root = join(parent, "demo");
  try {
    const scripts = join(parent, "scripts");
    await mkdir(scripts);
    for (const file of ["demo-data.mjs", "run-fixture.mjs", "multi-view-fixture.mjs"])
      await cp(join("scripts", file), join(scripts, file));
    await expect(execute(process.execPath, [join(scripts, "demo-data.mjs"), root])).rejects.toThrow(
      /ENOENT/
    );
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
