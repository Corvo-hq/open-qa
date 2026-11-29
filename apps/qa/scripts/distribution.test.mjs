import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { containsBuildPath, javascript, publicManifest, rewrite } from "./distribution-lib.mjs";

test("candidate manifests resolve the release train and reject private dependencies", () => {
  const names = new Map([
    ["@corvo/qa", "@candidate/qa"],
    ["@corvo/qa-engine", "@candidate/qa-engine"],
  ]);
  const pkg = {
    name: "@corvo/qa",
    exports: { "./hooks": "./src/hooks/api.ts" },
    bin: { "open-qa": "./src/cli.ts" },
    dependencies: { "@corvo/qa-engine": "workspace:*", zod: "catalog:" },
  };
  const candidate = publicManifest(
    pkg,
    names,
    "1.2.3-test.0",
    { catalog: { zod: "4.4.3" } },
    "candidate-qa"
  );
  assert.deepEqual(candidate.exports["./hooks"], {
    types: "./src/hooks/api.d.ts",
    import: "./src/hooks/api.js",
    default: "./src/hooks/api.js",
  });
  assert.equal(candidate.dependencies["@candidate/qa-engine"], "1.2.3-test.0");
  assert.equal(candidate.dependencies.zod, "4.4.3");
  assert.equal(candidate.bin["candidate-qa"], "./src/cli.js");
  assert.throws(
    () =>
      publicManifest(
        { ...pkg, dependencies: { "@corvo/private": "workspace:*" } },
        names,
        "1.0.0",
        {},
        "qa"
      ),
    /Private dependency/
  );
});

test("rewrites ESM imports, dynamic workers and declaration references for a candidate scope", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "qa-distribution-"));
  try {
    await writeFile(path.join(root, "worker.ts"), "");
    await writeFile(path.join(root, "worker.d.ts"), "");
    const names = new Map([["@corvo/qa-engine", "@candidate/qa-engine"]]);
    const source =
      'import { runFlow } from "@corvo/qa-engine"; export * from "./worker"; import("./worker.ts"); new URL("./worker.ts", import.meta.url);';
    const compiled = rewrite(source, path.join(root, "index.ts"), names);
    assert(!compiled.includes("@corvo/") && !compiled.includes("worker.ts"));
    assert.equal(compiled.match(/worker.js/g).length, 3);
    assert.match(
      rewrite('export * from "./worker";', path.join(root, "index.d.ts"), names, true),
      /worker.js/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves flow suffixes and data strings while rewriting only module references", () => {
  const source = `const suffix = ".flow.ts"; file.endsWith(".flow.ts"); const label = "@corvo/qa-engine";
  import type { Flow } from "@corvo/qa-engine"; type T = import("@corvo/qa-engine").Flow;
  require.resolve("@corvo/qa-engine"); require("@corvo/qa-engine");
  import.meta.resolve("@corvo/qa-engine"); new URL("./worker.ts", import.meta.url);
  new URL("./data.ts", "https://example.test");
  tsImport("./command.ts", import.meta.url);`;
  const result = rewrite(
    source,
    "flow.ts",
    new Map([["@corvo/qa-engine", "@candidate/qa-engine"]])
  );
  assert.equal(result.match(/\.flow\.ts/g).length, 2);
  assert.match(result, /label = "@corvo\/qa-engine"/);
  assert.match(result, /new URL\("\.\/data.ts", "https:/);
  assert.equal(result.match(/@candidate\/qa-engine/g).length, 5);
  assert.match(result, /worker.js/);
  assert.match(result, /tsImport\("\.\/command.js", import.meta.url\)/);
});

test("preserves declaration asset filenames", () => {
  assert.equal(javascript("style.d.ts"), "style.d.ts");
  assert.equal(javascript("module.d.mts"), "module.d.mts");
});

test("build path audit matches whole paths without rejecting Next modules or sibling paths", () => {
  for (const source of ["/app", "/home/u/open-qa", "/build/app.v1+test"]) {
    for (const content of [
      source,
      `"${source}"`,
      `'${source}/apps/studio'`,
      `root: ${source}\n`,
      `file://${source}/a.js`,
      `at f (${source}/a.js:1:2)`,
      `--root=${source}`,
      `PATH=/bin:${source}/node_modules/.bin`,
      `"${source}:1"`,
    ])
      assert.equal(containsBuildPath(content, source), true, content);
    for (const content of [
      `"${source}-data/file"`,
      `"${source}lication"`,
      `"/other${source}/file"`,
    ])
      assert.equal(containsBuildPath(content, source), false, content);
  }
  assert.equal(
    containsBuildPath('require("next/dist/server/app-render/app-render")', "/app"),
    false
  );
  assert.equal(containsBuildPath('require("next/dist/app/page")', "/app"), false);
});
