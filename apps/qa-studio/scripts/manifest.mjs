import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
export const protocol = 1;
export const buildInstruction = "Run the Studio workspace build command";
export async function fingerprint(appRoot) {
  const repo = path.resolve(appRoot, "../..");
  const hash = createHash("sha256");
  async function visit(relative) {
    const full = path.join(repo, relative);
    const info = await stat(full);
    if (info.isDirectory()) {
      for (const entry of (await readdir(full)).sort()) {
        if (
          ["node_modules", ".next", "docs", ".turbo"].includes(entry) ||
          /\.(test|spec)\./.test(entry) ||
          /\.(md|png|tsbuildinfo)$/.test(entry) ||
          entry === "next-env.d.ts"
        )
          continue;
        await visit(path.join(relative, entry));
      }
    } else {
      hash.update(relative);
      hash.update(await readFile(full));
    }
  }
  for (const entry of [
    "apps/qa-studio/app",
    "apps/qa-studio/src",
    "apps/qa-studio/scripts/launch.mjs",
    "apps/qa-studio/scripts/build.mjs",
    "apps/qa-studio/scripts/replay-runtime.mjs",
    "packages/qa-replay/src",
    "packages/qa-replay/package.json",
    "apps/qa-studio/scripts/manifest.mjs",
    "apps/qa-studio/proxy.ts",
    "apps/qa-studio/next.config.ts",
    "apps/qa-studio/postcss.config.mjs",
    "apps/qa-studio/package.json",
    "apps/qa-studio/tsconfig.json",
    "packages/tsconfig/nextjs.json",
    "packages/tsconfig/base.json",
    "packages/qa-inspect/src",
    "packages/qa-inspect/package.json",
    "packages/qa-engine/src",
    "packages/qa-engine/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
  ])
    await visit(entry);
  return hash.digest("hex");
}
export async function verifyBuild(appRoot) {
  let packaged;
  try {
    packaged = await readFile(path.join(appRoot, "studio-manifest.json"), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("Cannot read Studio manifest");
    if (existsSync(path.join(appRoot, "runtime/standalone.tar.gz")))
      throw new Error("Studio distribution manifest is missing. Reinstall the matching artifact.");
  }
  if (packaged !== undefined) {
    let manifest;
    try {
      manifest = JSON.parse(packaged);
      if (!manifest || typeof manifest !== "object") throw new Error();
    } catch {
      throw new Error(
        "Studio distribution is incompatible or damaged. Reinstall the matching artifact."
      );
    }
    const digest = createHash("sha256")
      .update(await readFile(path.join(appRoot, "runtime/standalone.tar.gz")))
      .digest("hex");
    if (
      manifest.distribution !== true ||
      manifest.protocol !== protocol ||
      manifest.fingerprint !== digest ||
      manifest.platform !== process.platform ||
      manifest.arch !== process.arch
    )
      throw new Error(
        "Studio distribution is incompatible or damaged. Reinstall the matching artifact."
      );
    return manifest;
  }
  try {
    const manifest = JSON.parse(
      await readFile(path.join(appRoot, ".next/studio-manifest.json"), "utf8")
    );
    if (manifest.protocol !== protocol || manifest.fingerprint !== (await fingerprint(appRoot)))
      throw new Error();
    await stat(path.join(appRoot, ".next/standalone/apps/qa-studio/server.js"));
    return manifest;
  } catch {
    throw new Error(`Studio build is missing or stale. ${buildInstruction}`);
  }
}
