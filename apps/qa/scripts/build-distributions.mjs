const packageBase = (base, config) => { const [name, ...rest] = base.split("/"); return [config.packageNames?.[name] ?? name, ...rest].join("/"); };
import process from "node:process";
import console from "node:console";
import { cp, mkdir, readFile, writeFile, chmod, symlink, rm } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import path from "node:path";
import { parseArgs } from "node:util";
import { build, transform } from "esbuild";
import ts from "typescript";
import { parse } from "yaml";
import {
  files,
  javascript,
  json,
  publicManifest,
  rewrite,
  saveJson,
  workspaces,
} from "./distribution-lib.mjs";

const repo = path.resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const { values } = parseArgs({
  options: {
    out: { type: "string" },
    scope: { type: "string", default: "@corvo" },
    version: { type: "string", default: "0.0.0" },
    bin: { type: "string", default: "open-qa" },
    "skip-studio": { type: "boolean" },
  },
});
if (!values.out) throw new Error("Provide --out <new-directory>");
if (
  !/^@[a-z0-9][a-z0-9-]*$/.test(values.scope) ||
  !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/.test(values.version) ||
  !/^[a-z][a-z0-9-]*$/.test(values.bin)
)
  throw new Error("Invalid candidate scope, version or bin");
const output = path.resolve(values.out);
await mkdir(output, { recursive: true });
const catalog = parse(await readFile(path.join(repo, "pnpm-workspace.yaml"), "utf8"));
const packages = await Promise.all(
  workspaces.map((dir) => json(path.join(repo, dir, "package.json")))
);
const releaseConfig = await json(path.join(repo, "apps/qa/public-repo/release.json"));
if (process.platform !== releaseConfig.platform.os[0] || process.arch !== releaseConfig.platform.cpu[0] || !process.report.getReport().header.glibcVersionRuntime) throw new Error("Build requires configured Linux x64 glibc platform");
const names = new Map(
  packages.map((pkg) => [pkg.name, `${values.scope}/${packageBase(pkg.name.split("/")[1], releaseConfig)}`])
);
const paths = {};
const notices = await readFile(new URL("./distribution-notices.md", import.meta.url), "utf8");

for (const [index, workspace] of workspaces.entries()) {
  const pkg = packages[index];
  const root = path.join(repo, workspace);
  const destination = path.join(output, path.basename(workspace));
  if (workspace === "apps/qa-studio") {
    if (!values["skip-studio"]) {
      const { packageStudio } = await import("../../qa-studio/scripts/package.mjs");
      await packageStudio(root, destination, values.version, names);
    } else continue;
  } else {
    await mkdir(destination, { recursive: true });
    const inputs = (await files(path.join(root, "src"))).filter(
      (file) =>
        !/\.(test|spec)\./.test(file) &&
        !file.includes("/fixtures/") &&
        !file.includes("/testbed/") &&
        !/[-.]smoke\.|\.fixture\./.test(file) &&
        (!file.includes("/testing/") || workspace === "packages/qa-engine") &&
        !/\/(?:test-|replay-test-)/.test(file)
    );
    if (workspace === "packages/qa-stage") inputs.push(path.join(root, "scripts/bundle.ts"));
    for (const file of inputs) {
      const relative = path.relative(root, file);
      const target = path.join(destination, javascript(relative));
      await mkdir(path.dirname(target), { recursive: true });
      if (/\.(ts|tsx|mts)$/.test(file) && !/\.d\.(ts|mts)$/.test(file)) {
        const source = rewrite(await readFile(file, "utf8"), file, names);
        const result = await transform(source, {
          loader: file.endsWith(".tsx") ? "tsx" : "ts",
          format: "esm",
          target: "node22",
          legalComments: "inline",
        });
        await writeFile(target, result.code);
      } else if (/\.(mjs|js)$/.test(file))
        await writeFile(target, rewrite(await readFile(file, "utf8"), file, names));
      else await cp(file, target);
    }
    await symlink(path.join(root, "node_modules"), path.join(destination, "node_modules"));
    const config = ts.parseJsonConfigFileContent(
      {
        compilerOptions: {
          target: "ES2023",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          skipLibCheck: true,
          esModuleInterop: true,
          resolveJsonModule: true,
          allowImportingTsExtensions: true,
          declaration: true,
          emitDeclarationOnly: true,
          rootDir: root,
          outDir: destination,
          types: ["node"],
          paths,
          typeRoots: [path.join(root, "node_modules/@types")],
        },
        files: inputs.filter((file) => /\.(ts|tsx|mts)$/.test(file)),
      },
      ts.sys,
      root
    );
    const program = ts.createProgram(config.fileNames, config.options);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    if (diagnostics.length) {
      console.error(
        ts.formatDiagnosticsWithColorAndContext(diagnostics, {
          getCanonicalFileName: (x) => x,
          getCurrentDirectory: () => root,
          getNewLine: () => "\n",
        })
      );
      throw new Error(`Declaration build failed: ${pkg.name}`);
    }
    program.emit();
    for (const file of await files(destination)) {
      if (/\.d\.(ts|mts)$/.test(file))
        await writeFile(file, rewrite(await readFile(file, "utf8"), file, names, true));
    }
    if (workspace === "apps/qa") {
      await cp(path.join(root, "drizzle"), path.join(destination, "drizzle"), { recursive: true });
      await cp(
        path.join(root, "problem-matcher.json"),
        path.join(destination, "problem-matcher.json")
      );
      const result = await build({
        entryPoints: [path.join(root, "src/report/browser.ts")],
        bundle: true,
        write: false,
        outdir: "report",
        platform: "browser",
        format: "iife",
        target: "es2022",
        minify: true,
        legalComments: "inline",
      });
      await writeFile(
        path.join(destination, "src/report/browser.js"),
        result.outputFiles.find((file) => file.path.endsWith(".js")).contents
      );
      await writeFile(
        path.join(destination, "src/report/browser.css"),
        result.outputFiles.find((file) => file.path.endsWith(".css")).text +
          (await readFile(path.join(root, "src/report/style.css"), "utf8"))
      );
    }
  }
  const manifest = publicManifest(pkg, names, values.version, catalog, values.bin);
  if (workspace === "apps/qa") manifest.dependencies["@types/pg"] = catalog.catalog["@types/pg"];
  if (workspace === "packages/qa-stage") manifest.dependencies.esbuild = catalog.catalog.esbuild;
  if (workspace === "apps/qa-studio") {
    manifest.dependencies = { yaml: manifest.dependencies.yaml };
  }
  manifest.os = releaseConfig.platform.os;
  manifest.cpu = releaseConfig.platform.cpu;
  manifest.engines = { node: releaseConfig.platform.node };
  await saveJson(path.join(destination, "package.json"), manifest);
  await writeFile(path.join(destination, "THIRD_PARTY_NOTICES.md"), notices);
  for (const file of ["LICENSE", "NOTICE", "THIRD_PARTY.md"])
    await cp(path.join(repo, file), path.join(destination, file));
  for (const bin of Object.values(manifest.bin ?? {}))
    await chmod(path.join(destination, bin), 0o755);
  for (const [entry, target] of Object.entries(manifest.exports)) {
    const key = pkg.name + (entry === "." ? "" : entry.slice(1));
    paths[key] = [path.resolve(destination, typeof target === "string" ? target : target.types)];
  }
  console.log(`Built ${manifest.name}@${manifest.version}`);
}
await saveJson(path.join(output, "release.json"), {
  version: values.version,
  scope: values.scope,
  packageNames: releaseConfig.packageNames,
  bin: values.bin,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
});

for (const workspace of workspaces)
  await rm(path.join(output, path.basename(workspace), "node_modules"), { force: true });
