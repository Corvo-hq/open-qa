const packageBase = (base, config) => {
  const [name, ...rest] = base.split("/");
  return [config.packageNames?.[name] ?? name, ...rest].join("/");
};
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

export const packages = [
  "qa-engine",
  "qa-inspect",
  "qa-replay",
  "qa-agents",
  "qa-stage",
  "qa-studio",
  "qa",
];
export function validateConfig(config, changelog) {
  assert(/^@[a-z0-9][a-z0-9-]*$/.test(config.scope), "Invalid scope");
  assert(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[a-z][a-z0-9]*(?:\.(?:0|[1-9]\d*|[a-z][a-z0-9-]*))*)?$/.test(
      config.version
    ),
    "Invalid release version"
  );
  assert(/^[a-z][a-z0-9-]*$/.test(config.bin), "Invalid bin");
  assert(/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(config.repository), "Invalid repository");
  assert.equal(typeof config.approved, "boolean");
  assert(changelog.split("\n").includes(`## ${config.version}`), "Missing version changelog");
  const prerelease = config.version.includes("-");
  const tag = prerelease ? config.version.split("-")[1].split(".")[0] : "latest";
  assert(
    !prerelease || ["alpha", "beta", "rc", "candidate"].includes(tag),
    "Unsupported prerelease dist-tag"
  );
  const selectedTag = config.distTag ?? tag;
  assert(
    prerelease
      ? ["next", "alpha", "beta", "rc", "candidate"].includes(selectedTag)
      : selectedTag === "latest",
    "Invalid configured dist-tag"
  );
  return selectedTag;
}
export function checkRef(config, env) {
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch", "Manual release only");
  assert.equal(env.GITHUB_REPOSITORY, config.repository, "Wrong repository");
  assert.equal(env.GITHUB_REF, `refs/tags/v${config.version}`, "Tag/version mismatch");
  assert.equal(env.GITHUB_REF_PROTECTED, "true", "Protected tag required");
}
export function checkPublish(config, env) {
  checkRef(config, env);
  assert.equal(typeof config.firstOidcVersion, "string", "Record first OIDC version");
  validateConfig(
    { ...config, version: config.firstOidcVersion, distTag: undefined },
    `## ${config.firstOidcVersion}`
  );
  assert.equal(typeof config.firstOidcPending, "boolean", "Record first OIDC publication state");
  if (config.firstOidcPending)
    assert.equal(config.version, config.firstOidcVersion, "First OIDC version mismatch");
  assert.equal(config.approved, true, "Owner approval is pending");
  assert.notEqual(config.repository, "OWNER/REPOSITORY");
  assert.equal(
    env.GITHUB_WORKFLOW_REF,
    `${config.repository}/.github/workflows/release.yaml@refs/tags/v${config.version}`
  );
  assert(env.ACTIONS_ID_TOKEN_REQUEST_URL, "OIDC job required");
  assert(!env.NODE_AUTH_TOKEN && !env.NPM_TOKEN, "Token fallback is forbidden");
  assert(
    !Object.entries(env).some(
      ([key, value]) => value && /^npm_config_.*(_auth|authtoken)/i.test(key)
    ),
    "npm configuration token fallback is forbidden"
  );
}
export function validateManifest(pkg, base, config) {
  assert.equal(pkg.name, `${config.scope}/${packageBase(base, config)}`);
  assert.equal(pkg.version, config.version, "Mixed release versions");
  assert.deepEqual(config.platform.os, ["linux"]);
  assert.deepEqual(config.platform.cpu, ["x64"]);
  assert.equal(config.platform.node, ">=22.23.4 <23");
  assert.deepEqual(pkg.os, config.platform.os, "Unsupported OS manifest");
  assert.deepEqual(pkg.cpu, config.platform.cpu, "Unsupported CPU manifest");
  assert.deepEqual(pkg.engines, { node: config.platform.node }, "Unsupported Node manifest");
  assert(
    !pkg.devDependencies && !pkg.scripts,
    "Release packages cannot have dev dependencies or lifecycle scripts"
  );
  assert(
    !/workspace:|catalog:|file:|link:/.test(JSON.stringify(pkg)),
    "Unresolved local dependency"
  );
  const names = packages.map((name) => `${config.scope}/${packageBase(name, config)}`);
  for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
    if (name.startsWith(`${config.scope}/`)) assert(names.includes(name), "Unknown train package");
    if (names.includes(name))
      assert.equal(version, config.version, "Internal dependency version mismatch");
  }
}
export function digest(bytes, algorithm = "sha256") {
  return createHash(algorithm)
    .update(bytes)
    .digest(algorithm === "sha512" ? "base64" : "hex");
}
export async function verifyArtifacts(directory, index, config, sha) {
  assert.deepEqual(index.config, config, "Artifact configuration differs from tag");
  assert.equal(index.sha, sha, "Artifact commit differs from checkout");
  assert.equal(index.packages.length, packages.length);
  assert.deepEqual(
    index.packages.map((entry) => entry.base),
    packages
  );
  for (const entry of index.packages) {
    assert.equal(
      entry.filename,
      `${config.scope.slice(1)}-${packageBase(entry.base, config)}-${config.version}.tgz`
    );
    const bytes = await readFile(path.join(directory, entry.filename));
    assert.equal(digest(bytes), entry.sha256, "Tarball digest mismatch");
    assert.equal(
      `sha512-${digest(bytes, "sha512")}`,
      entry.integrity,
      "Tarball integrity mismatch"
    );
  }
}
