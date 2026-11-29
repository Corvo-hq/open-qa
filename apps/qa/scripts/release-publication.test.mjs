import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { digest, packages } from "./release-lib.mjs";

const config = {
  scope: "@example",
  version: "1.0.0-rc.1",
  bin: "open-qa",
  repository: "example/open-qa",
  approved: true,
  platform: { os: ["linux"], cpu: ["x64"], node: ">=22.23.4 <23" },
  firstOidcVersion: "1.0.0-rc.1",
  firstOidcPending: false,
};
const sha = "a".repeat(40);
const source = fileURLToPath(new URL(".", import.meta.url));
const json = async (file) => JSON.parse(await readFile(file, "utf8"));

async function fixture(options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "release-publication-"));
  const scripts = path.join(root, "apps/qa/scripts");
  const metadata = path.join(root, "apps/qa/public-repo");
  const artifacts = path.join(root, "artifacts");
  const bin = path.join(root, "bin");
  for (const directory of [scripts, metadata, artifacts, bin, path.join(root, "package")])
    await mkdir(directory, { recursive: true });
  for (const file of await readdir(source))
    if (file.startsWith("release-") && file.endsWith(".mjs"))
      await copyFile(path.join(source, file), path.join(scripts, file));
  await writeFile(path.join(metadata, "release.json"), JSON.stringify(config));
  await writeFile(path.join(metadata, "CHANGELOG.md"), `## ${config.version}\n`);
  const index = { config, sha, tag: "rc", packages: [] };
  for (const base of packages) {
    const filename = `example-${base}-${config.version}.tgz`;
    await writeFile(
      path.join(root, "package/package.json"),
      JSON.stringify({
        name: `${config.scope}/${base}`,
        os: config.platform.os,
        cpu: config.platform.cpu,
        engines: { node: config.platform.node },
        version: config.version,
        private: false,
        repository: { type: "git", url: `git+https://github.com/${config.repository}.git` },
        publishConfig: {
          access: "public",
          registry: "https://registry.npmjs.org/",
          provenance: true,
        },
      })
    );
    execFileSync("tar", ["-czf", path.join(artifacts, filename), "-C", root, "package"]);
    const bytes = await readFile(path.join(artifacts, filename));
    index.packages.push({
      base,
      filename,
      sha256: digest(bytes),
      integrity: `sha512-${digest(bytes, "sha512")}`,
    });
  }
  await writeFile(path.join(artifacts, "release-index.json"), JSON.stringify(index));
  const database = path.join(root, "registry.json");
  await writeFile(database, JSON.stringify({ registry: {}, attempts: [], ...options }));
  await writeFile(path.join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' '${sha}'\n`, { mode: 0o755 });
  await writeFile(
    path.join(bin, "npm"),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const file = process.env.FAKE_REGISTRY;
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
const index = JSON.parse(fs.readFileSync(process.env.FAKE_INDEX, 'utf8'));
const save = () => fs.writeFileSync(file, JSON.stringify(db));
const fail = code => { save(); process.stdout.write(JSON.stringify({ error: { code } })); process.exit(1); };
if (process.argv[2] === 'view') {
  const base = process.argv[3].split('/')[1].split('@')[0];
  const entry = index.packages.find(entry => entry.base === base);
  if (db.conflict === base) { process.stdout.write(JSON.stringify({ integrity: 'wrong' })); process.exit(0); }
  if (!db.registry[base]) fail('E404');
  if (db.delayed === base && !db.delayedOnce) { db.delayedOnce = true; fail('E404'); }
  process.stdout.write(JSON.stringify(db.registry[base]));
} else if (process.argv[2] === 'publish') {
  const entry = index.packages.find(entry => entry.filename === path.basename(process.argv[3]));
  db.attempts.push(entry.base);
  if (db.failBefore === entry.base && !db.failed) { db.failed = true; fail('E503'); }
  if (db.registry[entry.base]) fail('EPUBLISHCONFLICT');
  db.registry[entry.base] = { integrity: entry.integrity, attestations: { url: 'https://registry.example/' + entry.base } };
  save();
  if (db.failAfter === entry.base && !db.failed) { db.failed = true; fail('ECONNRESET'); }
} else fail('EUNEXPECTED');
`,
    { mode: 0o755 }
  );
  return {
    root,
    artifacts,
    database,
    run: () =>
      spawnSync(process.execPath, [path.join(scripts, "release-train.mjs"), "publish", artifacts], {
        encoding: "utf8",
        timeout: 30000,
        env: {
          PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
          FAKE_REGISTRY: database,
          FAKE_INDEX: path.join(artifacts, "release-index.json"),
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REPOSITORY: config.repository,
          GITHUB_REF: `refs/tags/v${config.version}`,
          GITHUB_REF_PROTECTED: "true",
          GITHUB_WORKFLOW_REF: `${config.repository}/.github/workflows/release.yaml@refs/tags/v${config.version}`,
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
        },
      }),
  };
}

const success = (result) => assert.equal(result.status, 0, result.stderr);

test("publication waits for a newly published version to become visible", async () => {
  const f = await fixture({ delayed: "qa-engine" });
  try {
    success(f.run());
    assert.deepEqual((await json(f.database)).attempts, packages);
    assert.equal((await json(path.join(f.artifacts, "published.json"))).packages.length, 7);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("publication resumes exact artifacts and preserves existing receipts", async () => {
  const f = await fixture({ failBefore: "qa-inspect" });
  try {
    assert.notEqual(f.run().status, 0);
    const receipt = path.join(f.artifacts, "published.json");
    const previous = await json(receipt);
    assert.equal(previous.packages.length, 1);
    success(f.run());
    const current = await json(receipt);
    assert.deepEqual(current.packages[0], previous.packages[0]);
    assert.equal(current.packages.length, 7);
    assert.equal(
      (await json(f.database)).attempts.filter((base) => base === "qa-engine").length,
      1
    );
    success(f.run());
    assert.deepEqual(await json(receipt), current);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("publication recovers a registry success even when no receipt was saved", async () => {
  const f = await fixture({ failAfter: "qa-engine" });
  try {
    assert.notEqual(f.run().status, 0);
    success(f.run());
    assert.deepEqual((await json(f.database)).attempts, packages);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("publication refuses a conflicting registry version without publishing", async () => {
  const f = await fixture({ conflict: "qa-engine" });
  try {
    assert.notEqual(f.run().status, 0);
    assert.deepEqual((await json(f.database)).attempts, []);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});
