const packageBase = (base, config) => {
  const [name, ...rest] = base.split("/");
  return [config.packageNames?.[name] ?? name, ...rest].join("/");
};
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import process from "node:process";
import console from "node:console";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { cp, mkdir, readFile, writeFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { containsBuildPath, files, json, workspaces } from "./distribution-lib.mjs";

const execute = promisify(execFile);
const checkout = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
async function auditTree(root, scope, includeDependencies = false) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name === "node_modules" && !includeDependencies) continue;
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) await auditTree(file, scope, includeDependencies);
    else if (entry.isFile()) {
      const bytes = await readFile(file);
      assert(
        !(bytes.includes(0)
          ? bytes.includes(checkout)
          : containsBuildPath(bytes.toString("utf8"), checkout)),
        `Build checkout path in ${file}`
      );
      if (scope !== "@corvo" && /\.(mjs|js)$/.test(file))
        assert(!bytes.includes("@corvo/"), `Original scope in ${file}`);
    }
  }
}

const [build, destination] = process.argv.slice(2, 4).map((value) => path.resolve(value));
const publishable = process.argv[4] === "--public";
if (process.argv[4] && !publishable) throw new Error("Unknown verification mode");
if (!build || !destination)
  throw new Error("Usage: verify-distributions.mjs <build> <new-consumer>");
await mkdir(destination);
const release = await json(path.join(build, "release.json"));
const tarballs = [];
const declarations = [];
for (const workspace of workspaces) {
  const root = path.join(build, path.basename(workspace));
  const pkg = await json(path.join(root, "package.json"));
  assert.equal(pkg.version, release.version);
  assert.equal(pkg.private, !publishable);
  assert(!pkg.devDependencies);
  if (publishable) {
    assert.equal(pkg.publishConfig?.access, "public");
    assert.equal(pkg.publishConfig?.provenance, true);
    assert.equal(pkg.publishConfig?.registry, "https://registry.npmjs.org/");
    assert(pkg.repository?.url.startsWith("git+https://github.com/"));
  }
  assert(!/workspace:|catalog:|file:|link:/.test(JSON.stringify(pkg)));
  for (const name of Object.keys(pkg.dependencies))
    assert(!name.startsWith("@corvo/") || name.startsWith(release.scope + "/qa"));
  for (const [entry, target] of Object.entries(pkg.exports)) {
    for (const file of typeof target === "string" ? [target] : Object.values(target))
      await readFile(path.join(root, file));
    if (typeof target === "object")
      declarations.push(pkg.name + (entry === "." ? "" : entry.slice(1)));
  }
  await auditTree(root, release.scope);
  if (workspace === "apps/qa-studio") {
    const archive = path.join(root, "runtime/standalone.tar.gz");
    const entries = (await execute("tar", ["-tzf", archive], { maxBuffer: 8 * 1024 * 1024 })).stdout
      .trim()
      .split("\n");
    assert(entries.every((entry) => !entry.startsWith("/") && !entry.split("/").includes("..")));
    assert(
      entries.every((entry) => !/(?:^|\/)(?:\.env[^/]*|fixtures|testbed)(?:\/|$)/.test(entry))
    );
    for (const required of [
      "apps/qa-studio/server.js",
      "apps/qa-studio/.next/static/",
      "apps/qa-studio/public/",
    ])
      assert(
        entries.some((entry) => entry === "./" + required),
        `Missing Studio asset: ${required}`
      );
    const extracted = path.join(destination, "archive-check");
    await mkdir(extracted);
    try {
      await execute("tar", ["-xzf", archive, "-C", extracted]);
      await auditTree(extracted, release.scope, true);
    } finally {
      await rm(extracted, { recursive: true, force: true });
    }
  }
  const packed = JSON.parse(
    (await execute("npm", ["pack", "--json", "--pack-destination", destination], { cwd: root }))
      .stdout
  )[0];
  assert(
    packed.files.every(
      (file) => !/(?:^|\/)(?:node_modules|\.env[^/]*|fixtures|testbed)(?:\/|$)/.test(file.path)
    )
  );
  assert(
    packed.files.every(
      (file) => !/\.(tsx?|mts)$/.test(file.path) || /\.d\.(ts|mts)$/.test(file.path)
    )
  );
  tarballs.push(path.join(destination, packed.filename));
}
await writeFile(
  path.join(destination, "package.json"),
  JSON.stringify({ private: true, type: "module" })
);
const stage = await json(path.join(build, "qa-stage/package.json"));
await execute(
  "npm",
  [
    "install",
    "--no-audit",
    "--no-fund",
    ...tarballs,
    "typescript@5.9.3",
    "@types/node@22",
    `esbuild@${stage.dependencies.esbuild}`,
    `playwright@${stage.dependencies.playwright}`,
  ],
  { cwd: destination, maxBuffer: 8 * 1024 * 1024 }
);
const imports = declarations
  .map((name, i) => `import type * as api${i} from ${JSON.stringify(name)};`)
  .join("\n");
await writeFile(
  path.join(destination, "consumer.ts"),
  `${imports}\nimport { parseFlow, compile } from "${release.scope}/${packageBase("qa-engine", release)}";\nconst key: string = compile(parseFlow({})).key;\nvoid key;\nimport { assertPublishableRuns } from "${release.scope}/${packageBase("qa", release)}/publication-check";\nimport { loadFlows, loadFlowDocument, type LoadedFlow } from "${release.scope}/${packageBase("qa", release)}/flows";\nconst gate: (root: string, secrets: Iterable<string>) => Promise<void> = assertPublishableRuns;\nconst flows: Promise<import("${release.scope}/${packageBase("qa-engine", release)}").FlowSpec[]> = loadFlows(".qa");\nconst document: Promise<LoadedFlow> = loadFlowDocument(".qa/sample.flow.yaml", ".qa");\nvoid gate; void flows; void document;\n`
);
await writeFile(
  path.join(destination, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      target: "ES2023",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      types: ["node"],
    },
    files: ["consumer.ts"],
  })
);
await execute(process.execPath, ["node_modules/typescript/bin/tsc"], { cwd: destination });
await cp(new URL("./distribution-smoke.mjs", import.meta.url), path.join(destination, "smoke.mjs"));
await cp(
  new URL("./studio-smoke.mjs", import.meta.url),
  path.join(destination, "studio-smoke.mjs")
);
await writeFile(path.join(destination, "release.json"), JSON.stringify(release));
const result = await execute(process.execPath, ["smoke.mjs"], {
  cwd: destination,
  timeout: 180000,
  maxBuffer: 1024 * 1024,
});
console.log(result.stdout);
for (const workspace of workspaces) {
  const root = path.join(
    destination,
    "node_modules",
    release.scope,
    packageBase(path.basename(workspace), release)
  );
  await files(root);
}
console.log("Clean tarball installation, declaration consumer and runtime acceptance passed.");

const isolated = destination + "-studio-only";
await mkdir(isolated);
await writeFile(
  path.join(isolated, "package.json"),
  JSON.stringify({ private: true, type: "module" })
);
await writeFile(
  path.join(isolated, ".npmrc"),
  "node-linker=isolated\nhoist=false\nshamefully-hoist=false\n"
);
await execute("pnpm", ["add", "--ignore-scripts", tarballs.at(-1)], {
  cwd: isolated,
  maxBuffer: 8 * 1024 * 1024,
});
const studio = path.join(
  isolated,
  "node_modules",
  release.scope,
  packageBase("qa-studio", release)
);
const fixture = (await readdir(destination)).find((name) => name.startsWith("smoke-"));
assert(fixture, "Missing synthetic consumer fixture");
await cp(path.join(destination, fixture, "demo"), path.join(isolated, "demo"), {
  recursive: true,
});
const { chromium } = await import(
  pathToFileURL(path.join(destination, "node_modules/playwright/index.mjs"))
);
const { verifyStudio } = await import("./studio-smoke.mjs");
await verifyStudio(path.join(studio, "scripts/launch.mjs"), path.join(isolated, "demo"), chromium);
assert(!(await readdir(path.join(isolated, "node_modules"))).includes("yaml"));
console.log("Isolated Studio-only pnpm installation and browser acceptance passed.");
