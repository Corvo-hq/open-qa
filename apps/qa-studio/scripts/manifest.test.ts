import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { verifyBuild, protocol } from "./manifest.mjs";

it("verifies installed Studio without a checkout and rejects damaged or incompatible artifacts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-distribution-"));
  try {
    await mkdir(path.join(root, "runtime"));
    const archive = path.join(root, "runtime/standalone.tar.gz");
    await writeFile(archive, "synthetic archive");
    const manifest = {
      protocol,
      distribution: true,
      version: "0.0.0",
      platform: process.platform,
      arch: process.arch,
      fingerprint: createHash("sha256").update("synthetic archive").digest("hex"),
    };
    const file = path.join(root, "studio-manifest.json");
    await writeFile(file, JSON.stringify(manifest));
    await expect(verifyBuild(root)).resolves.toMatchObject({ distribution: true });
    await writeFile(file, JSON.stringify({ ...manifest, arch: "unsupported" }));
    await expect(verifyBuild(root)).rejects.toThrow("incompatible or damaged");
    await writeFile(file, JSON.stringify(manifest));
    await writeFile(archive, "changed archive");
    await expect(verifyBuild(root)).rejects.toThrow("incompatible or damaged");
    await writeFile(file, "{");
    await expect(verifyBuild(root)).rejects.toThrow("incompatible or damaged");
    await rm(file);
    await expect(verifyBuild(root)).rejects.toThrow("manifest is missing");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("requires explicit build for missing and incompatible protocol manifests", async () => {
  const root = await mkdtemp(path.join(process.cwd(), ".fixture-build-"));
  try {
    await expect(verifyBuild(root)).rejects.toThrow("Run the Studio workspace build command");
    await mkdir(path.join(root, ".next"));
    await writeFile(
      path.join(root, ".next/studio-manifest.json"),
      JSON.stringify({ protocol: 999, fingerprint: "old" })
    );
    await expect(verifyBuild(root)).rejects.toThrow("missing or stale");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
