import { URL } from "node:url";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import {
  checkPublish,
  checkRef,
  digest,
  packages,
  validateConfig,
  validateManifest,
  verifyArtifacts,
} from "./release-lib.mjs";

const config = {
  scope: "@example",
  version: "1.2.3-rc.1",
  bin: "open-qa",
  repository: "example/open-qa",
  approved: true,
  platform: { os: ["linux"], cpu: ["x64"], node: ">=22.23.4 <23" },
  firstOidcVersion: "1.2.3-rc.1",
  firstOidcPending: false,
};
const trusted = {
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: config.repository,
  GITHUB_REF: `refs/tags/v${config.version}`,
  GITHUB_REF_PROTECTED: "true",
  GITHUB_WORKFLOW_REF: `${config.repository}/.github/workflows/release.yaml@refs/tags/v${config.version}`,
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
};
const workflow = async (name) =>
  parse(
    await readFile(new URL(`../../../.github/workflows/${name}.yaml`, import.meta.url), "utf8")
  );

test("release configuration requires a versioned changelog and safe prerelease dist-tag", () => {
  assert.equal(validateConfig(config, `## ${config.version}\nNotes`), "rc");
  assert.equal(validateConfig({ ...config, version: "1.2.3" }, "## 1.2.3"), "latest");
  for (const version of [
    "01.2.3",
    "1.2",
    "1.2.3-rc.01",
    "1.2.3-123",
    "1.2.3;echo",
    "1.2.3-latest.1",
    "1.2.3-v2.1",
    "1.2.3-x.1",
  ]) {
    assert.throws(() => validateConfig({ ...config, version }, `## ${version}`));
  }
  assert.throws(() => validateConfig(config, "## Unreleased"), /changelog/);
});

test("all package and dependency versions belong to one complete train", () => {
  const pkg = {
    name: "@example/qa",
    os: config.platform.os,
    cpu: config.platform.cpu,
    engines: { node: config.platform.node },
    version: config.version,
    dependencies: { "@example/qa-engine": config.version },
  };
  validateManifest(pkg, "qa", config);
  for (const broken of [
    { ...pkg, version: "1.2.4" },
    { ...pkg, scripts: { prepublishOnly: "exit 0" } },
    { ...pkg, dependencies: { "@example/qa-engine": "^1.2.3" } },
    { ...pkg, dependencies: { "@example/missing": config.version } },
    { ...pkg, dependencies: { dep: "workspace:*" } },
  ])
    assert.throws(() => validateManifest(broken, "qa", config));
});

test("publish refuses PRs, forks, unprotected tags, missing approval and token fallback", () => {
  checkPublish(config, trusted);
  for (const changes of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "pull_request_target" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REPOSITORY: "fork/open-qa" },
    { GITHUB_REF: "refs/heads/main" },
    { GITHUB_REF: "refs/tags/v9.9.9" },
    { GITHUB_REF_PROTECTED: "false" },
    { GITHUB_WORKFLOW_REF: "example/open-qa/.github/workflows/ci.yaml@refs/heads/main" },
    { ACTIONS_ID_TOKEN_REQUEST_URL: "" },
    { NODE_AUTH_TOKEN: "fake-token" },
    { NPM_TOKEN: "fake-token" },
    { "npm_config_//registry.npmjs.org/:_authToken": "fake-token" },
    { NPM_CONFIG__AUTH: "fake-token" },
  ])
    assert.throws(() => checkPublish(config, { ...trusted, ...changes }));
  assert.throws(() => checkPublish({ ...config, approved: false }, trusted), /approval/);
  assert.throws(() => checkRef(config, { ...trusted, GITHUB_REF: "refs/tags/v0.0.1" }));
});

test("first OIDC publication follows release metadata and blocks other pending versions", async () => {
  const metadata = JSON.parse(
    await readFile(new URL("../public-repo/release.json", import.meta.url), "utf8")
  );
  const initial = { ...config, firstOidcPending: true };
  const environment = (release) => ({
    ...trusted,
    GITHUB_REPOSITORY: release.repository,
    GITHUB_REF: `refs/tags/v${release.version}`,
    GITHUB_WORKFLOW_REF: `${release.repository}/.github/workflows/release.yaml@refs/tags/v${release.version}`,
  });
  checkPublish(metadata, environment(metadata));
  checkPublish(initial, environment(initial));
  const later = { ...initial, version: "1.2.3-rc.2" };
  assert.throws(() => checkPublish(later, environment(later)), /First OIDC version mismatch/);
  checkPublish({ ...later, firstOidcPending: false }, environment(later));
  const stable = { ...config, version: "1.2.3", distTag: "latest", firstOidcPending: false };
  checkPublish(stable, environment(stable));
  for (const firstOidcVersion of [undefined, "invalid", "0.1.0-unknown.1"])
    assert.throws(() => checkPublish({ ...initial, firstOidcVersion }, environment(initial)));
});

test("final artifacts reject changed bytes, missing packages, traversal and wrong commits", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "release-artifacts-"));
  try {
    const bytes = Buffer.from("synthetic tarball bytes");
    const index = { config, sha: "a".repeat(40), packages: [] };
    for (const base of packages) {
      const filename = `example-${base}-${config.version}.tgz`;
      await writeFile(path.join(root, filename), bytes);
      index.packages.push({
        base,
        filename,
        sha256: digest(bytes),
        integrity: `sha512-${digest(bytes, "sha512")}`,
      });
    }
    await verifyArtifacts(root, index, config, index.sha);
    await assert.rejects(verifyArtifacts(root, index, config, "b".repeat(40)));
    await assert.rejects(
      verifyArtifacts(root, { ...index, packages: index.packages.slice(1) }, config, index.sha)
    );
    await assert.rejects(
      verifyArtifacts(
        root,
        {
          ...index,
          packages: index.packages.map((entry, i) =>
            i ? entry : { ...entry, filename: "../escape.tgz" }
          ),
        },
        config,
        index.sha
      )
    );
    await writeFile(path.join(root, index.packages[0].filename), "tampered");
    await assert.rejects(verifyArtifacts(root, index, config, index.sha), /digest mismatch/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("public PR CI has no credentials or release permission and checks every workspace", async () => {
  const ci = await workflow("ci");
  assert.deepEqual(Object.keys(ci.on).sort(), ["pull_request", "push"]);
  assert.deepEqual(ci.permissions, { contents: "read" });
  const source = JSON.stringify(ci);
  assert(!/secrets\.|id-token|self-hosted|pull_request_target|workflow_run|publish /.test(source));
  assert.match(source, /public-ci.mjs checks/);
  assert.match(source, /public-ci.mjs tests/);
  assert.match(source, /release-train.mjs dry-run/);
  const runner = await readFile(new URL("./public-ci.mjs", import.meta.url), "utf8");
  assert.match(runner, /for \(const workspace of workspaces\)/);
  assert(!runner.includes("--passWithNoTests"));
  const { workspaces } = await import("./distribution-lib.mjs");
  assert.deepEqual(workspaces.map((dir) => path.basename(dir)).sort(), [...packages].sort());
});

test("publish job covers the sequential registry waits and workflow overhead", async () => {
  const release = await workflow("release");
  // Each package can spend ten minutes waiting for registry visibility.
  assert(release.jobs.publish["timeout-minutes"] >= packages.length * 10 + 20);
});

test("workflow guards deny release permissions for every PR and nonapproved context", async () => {
  const release = await workflow("release");
  const smoke = await workflow("trusted-smoke");
  assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(smoke.on), ["workflow_dispatch"]);
  assert.deepEqual(release.permissions, { contents: "read" });
  assert.deepEqual(release.jobs.publish.permissions, { contents: "read", "id-token": "write" });
  assert.equal(release.jobs.publish.environment, "npm-release");
  assert.equal(release.jobs.publish.needs, "verify");
  assert.equal(smoke.jobs.smoke.environment, "paid-smoke");
  const context = {
    github: {
      event_name: "workflow_dispatch",
      repository: config.repository,
      ref: trusted.GITHUB_REF,
      ref_protected: true,
    },
    vars: { RELEASE_REPOSITORY: config.repository, NPM_PUBLISH_ENABLED: "true" },
    inputs: { publish: true, confirm_cost: true },
    startsWith: (value, prefix) => value.startsWith(prefix),
  };
  const allowed = (job, changes = {}) => runInNewContext(job.if, { ...context, ...changes });
  assert(allowed(release.jobs.verify));
  assert(allowed(release.jobs.publish));
  for (const event_name of ["pull_request", "pull_request_target", "push", "workflow_run"]) {
    for (const job of [release.jobs.verify, release.jobs.publish])
      assert(!allowed(job, { github: { ...context.github, event_name } }));
  }
  for (const changes of [
    { repository: "fork/open-qa" },
    { ref_protected: false },
    { ref: "refs/heads/topic" },
  ]) {
    for (const job of [release.jobs.verify, release.jobs.publish])
      assert(!allowed(job, { github: { ...context.github, ...changes } }));
  }
  assert(!allowed(release.jobs.publish, { inputs: { publish: false } }));
  assert(
    !allowed(release.jobs.publish, { vars: { ...context.vars, NPM_PUBLISH_ENABLED: "false" } })
  );
  const smokeContext = { ...context.github, ref: "refs/heads/main" };
  assert(allowed(smoke.jobs.smoke, { github: smokeContext }));
  for (const changes of [
    ...["pull_request", "pull_request_target", "push", "workflow_run"].map((event_name) => ({
      event_name,
    })),
    { repository: "fork/open-qa" },
    { ref_protected: false },
    { ref: "refs/heads/topic" },
    { ref: trusted.GITHUB_REF },
  ])
    assert(!allowed(smoke.jobs.smoke, { github: { ...smokeContext, ...changes } }));
  assert(!allowed(smoke.jobs.smoke, { github: smokeContext, inputs: { confirm_cost: false } }));
  for (const name of ["ci", "release", "trusted-smoke"]) {
    for (const job of Object.values((await workflow(name)).jobs)) {
      assert.equal(job["runs-on"], "ubuntu-24.04");
      assert(job["timeout-minutes"] > 0);
      for (const step of job.steps.filter((step) => step.uses)) {
        assert.match(step.uses, /^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
        if (step.uses.startsWith("actions/setup-node@"))
          assert.equal(step.with["package-manager-cache"], false);
        if (step.uses.startsWith("pnpm/action-setup@")) assert.equal(step.with.cache, false);
      }
      const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
      assert.equal(checkout.with["persist-credentials"], false);
      if (name !== "ci") assert.equal(checkout.with.ref, "${{ github.sha }}");
    }
  }
});
