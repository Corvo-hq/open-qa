import { build } from "esbuild";
import path from "node:path";
export async function buildReplay(appRoot) {
  await build({
    entryPoints: [path.join(appRoot, "src/replay-runtime.ts")],
    bundle: true,
    outdir: path.join(appRoot, "public/replay-runtime"),
    platform: "browser",
    format: "iife",
    target: "es2022",
    minify: true,
  });
}
