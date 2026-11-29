const packageBase = (base, config) => { const [name, ...rest] = base.split("/"); return [config.packageNames?.[name] ?? name, ...rest].join("/"); };
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import console from "node:console";
import { fileURLToPath, URL } from "node:url";
import {
  checkPublish,
  checkRef,
  digest,
  packages,
  validateConfig,
  validateManifest,
  verifyArtifacts,
} from "./release-lib.mjs";

import { waitForRegistryDist } from "./release-registry.mjs";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const metadata = path.join(repo, "apps/qa/public-repo");
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));
const save = async (file, data) => {
  await writeFile(`${file}.tmp`, JSON.stringify(data, null, 2) + "\n");
  await rename(`${file}.tmp`, file);
};
const config = await readJson(path.join(metadata, "release.json"));
const changelog = await readFile(path.join(metadata, "CHANGELOG.md"), "utf8");
const tag = validateConfig(config, changelog);
const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
const [command, destination] = process.argv.slice(2);
function run(script, args) {
  execFileSync(process.execPath, [path.join(repo, "apps/qa/scripts", script), ...args], {
    cwd: repo,
    stdio: "inherit",
  });
}
if (command === "check-ref") {
  checkRef(config, process.env);
} else if (command === "dry-run") {
  assert(destination, "Provide a new output directory");
  const root = path.resolve(destination);
  await mkdir(path.dirname(root), { recursive: true });
  await mkdir(root);
  const build = path.join(root, "build");
  const consumer = path.join(root, "consumer");
  const artifacts = path.join(root, "artifacts");
  run("build-distributions.mjs", [
    "--out",
    build,
    "--scope",
    config.scope,
    "--version",
    config.version,
    "--bin",
    config.bin,
  ]);
  for (const base of packages) {
    const file = path.join(build, base, "package.json");
    const pkg = await readJson(file);
    validateManifest(pkg, base, config);
    assert.equal(pkg.private, true, "Expected unpublished candidate");
    pkg.private = false;
    pkg.repository = { type: "git", url: `git+https://github.com/${config.repository}.git` };
    pkg.publishConfig = {
      access: "public",
      registry: "https://registry.npmjs.org/",
      provenance: true,
    };
    await save(file, pkg);
  }
  run("verify-distributions.mjs", [build, consumer, "--public"]);
  await mkdir(artifacts);
  const index = { config, sha, tag, packages: [] };
  for (const base of packages) {
    const filename = `${config.scope.slice(1)}-${packageBase(base, config)}-${config.version}.tgz`;
    const source = path.join(consumer, filename);
    const bytes = await readFile(source);
    await cp(source, path.join(artifacts, filename));
    index.packages.push({
      base,
      filename,
      sha256: digest(bytes),
      integrity: `sha512-${digest(bytes, "sha512")}`,
    });
  }
  await save(path.join(artifacts, "release-index.json"), index);
  await writeFile(path.join(artifacts, "CHANGELOG.md"), changelog);
  await verifyArtifacts(artifacts, index, config, sha);
  console.log(
    "Dry-run passed: seven final public manifests, clean installs, browser acceptance and digests; no publish invoked."
  );
} else if (command === "publish") {
  checkPublish(config, process.env);
  assert(destination, "Provide verified artifacts");
  const directory = path.resolve(destination);
  const index = await readJson(path.join(directory, "release-index.json"));
  await verifyArtifacts(directory, index, config, sha);
  assert.equal(index.tag, tag);
  for (const entry of index.packages) {
    const pkg = JSON.parse(
      execFileSync("tar", ["-xOf", path.join(directory, entry.filename), "package/package.json"], {
        encoding: "utf8",
      })
    );
    validateManifest(pkg, entry.base, config);
    assert.equal(pkg.private, false);
    assert.equal(pkg.repository.url, `git+https://github.com/${config.repository}.git`);
    assert.deepEqual(pkg.publishConfig, {
      access: "public",
      registry: "https://registry.npmjs.org/",
      provenance: true,
    });
  }
  const receipt = path.join(directory, "published.json");
  const receipts = await readJson(receipt).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return { sha, version: config.version, packages: [] };
  });
  assert.equal(receipts.sha, sha, "Receipt commit mismatch");
  assert.equal(receipts.version, config.version, "Receipt version mismatch");
  assert(Array.isArray(receipts.packages));
  assert.equal(
    new Set(receipts.packages.map((entry) => entry.name)).size,
    receipts.packages.length
  );
  for (const previous of receipts.packages) {
    const entry = index.packages.find((entry) => `${config.scope}/${packageBase(entry.base, config)}` === previous.name);
    assert(entry, "Receipt contains an unknown package");
    assert.equal(previous.integrity, entry.integrity, "Receipt integrity mismatch");
    assert.equal(previous.sha256, entry.sha256, "Receipt digest mismatch");
  }
  for (const entry of index.packages) {
    const name = `${config.scope}/${packageBase(entry.base, config)}`;
    let published = receipts.packages.find((previous) => previous.name === name);
    let dist = await waitForRegistryDist(`${name}@${config.version}`, entry.integrity, {
      allowMissing: !published,
    });
    if (!dist) {
      execFileSync(
        "npm",
        [
          "publish",
          path.join(directory, entry.filename),
          "--access",
          "public",
          "--tag",
          tag,
          "--provenance",
          "--ignore-scripts",
          "--registry=https://registry.npmjs.org/",
          "--userconfig=/dev/null",
        ],
        { cwd: repo, stdio: "inherit" }
      );
    }
    if (!published) {
      published = {
        name,
        sha256: entry.sha256,
        integrity: entry.integrity,
        provenance: "pending-registry-verification",
      };
      receipts.packages.push(published);
    }
    await save(receipt, receipts);
    dist ??= await waitForRegistryDist(`${name}@${config.version}`, entry.integrity);
    published.provenance = dist.attestations.url;
    await save(receipt, receipts);
  }
} else throw new Error("Use check-ref, dry-run <new-directory> or publish <verified-artifacts>");
