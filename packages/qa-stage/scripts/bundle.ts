import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));

/** Runtime assets stay beside the single JS; the Pi extension is embedded as a module. */
export async function bundleStage(outDir = resolve(root, "dist")) {
  await mkdir(outDir, { recursive: true });
  const recorderEntry = require.resolve("@rrweb/record");
  const recorderDir = dirname(recorderEntry);
  const recorder = {
    script: await readFile(resolve(recorderDir, "record.umd.min.cjs"), "utf8"),
    version: (
      JSON.parse(await readFile(resolve(recorderDir, "../package.json"), "utf8")) as {
        version: string;
      }
    ).version,
  };
  const extension = await build({
    absWorkingDir: root,
    entryPoints: [require.resolve("@corvo/qa-agents/pi-extension")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    write: false,
    minify: true,
  });
  const result = await build({
    absWorkingDir: root,
    entryPoints: [
      new URL(import.meta.url).pathname.endsWith(".js") ? "src/main.js" : "src/main.ts",
    ],
    outfile: resolve(outDir, "stage.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    sourcemap: false,
    minifySyntax: true,
    metafile: true,
    external: ["@axe-core/playwright", "axe-core", "playwright", "sharp", "zod"],
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
    define: {
      __QA_BUNDLED_RECORDER__: JSON.stringify(recorder),
      __QA_BUNDLED_PI_EXTENSION__: JSON.stringify(extension.outputFiles[0]!.text),
    },
  });
  const pkg = JSON.parse(await readFile(resolve(root, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const browser = require("playwright/package.json") as { version: string };
  const zod = require("zod/package.json") as { version: string };
  // Explicit runtime asset versions; the rest of the server and rrweb are bundled.
  const runtime =
    JSON.stringify(
      {
        private: true,
        type: "module",
        dependencies: {
          "@axe-core/playwright": pkg.dependencies["@axe-core/playwright"],
          "axe-core": pkg.dependencies["axe-core"],
          playwright: browser.version,
          sharp: pkg.dependencies.sharp,
          zod: zod.version,
        },
      },
      null,
      2
    ) + "\n";
  await writeFile(resolve(outDir, "package.json"), runtime);
  return {
    outDir,
    bundle: await readFile(resolve(outDir, "stage.mjs")),
    runtime,
    metafile: result.metafile,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = await bundleStage(process.argv[2]);
  console.log(`Bundled QA stage in ${output.outDir}`);
}
