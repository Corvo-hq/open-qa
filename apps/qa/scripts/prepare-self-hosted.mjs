import process from "node:process";
import console from "node:console";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";

const [buildArg, outputArg] = process.argv.slice(2);
if (!buildArg || !outputArg)
  throw new Error(
    "Usage: prepare-self-hosted.mjs <distribution-directory> <new-consumer-directory>"
  );
const build = path.resolve(buildArg);
const output = path.resolve(outputArg);
const release = JSON.parse(await readFile(path.join(build, "release.json"), "utf8"));
if (
  !/^@[a-z0-9][a-z0-9-]*$/.test(release.scope) ||
  release.platform !== process.platform ||
  release.arch !== process.arch
)
  throw new Error("Build a complete candidate train for this platform first");
const names = ["qa-engine", "qa-agents", "qa-stage", "qa-inspect", "qa-replay", "qa", "qa-studio"];
const manifests = await Promise.all(
  names.map(async (name) => {
    const manifest = JSON.parse(await readFile(path.join(build, name, "package.json"), "utf8"));
    if (manifest.name !== `${release.scope}/${name}` || manifest.version !== release.version)
      throw new Error("Candidate train mismatch");
    return manifest;
  })
);
await mkdir(output);
await mkdir(path.join(output, "packages"));
const dependencies = {};
const checksums = {};
for (const [index, name] of names.entries()) {
  const packed = JSON.parse(
    execFileSync(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", path.join(output, "packages")],
      {
        cwd: path.join(build, name),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }
    )
  );
  const relative = `packages/${packed[0].filename}`;
  dependencies[manifests[index].name] = `file:${relative}`;
  checksums[relative] = createHash("sha256")
    .update(await readFile(path.join(output, relative)))
    .digest("hex");
}
const qa = manifests[names.indexOf("qa")];
for (const name of ["jose", "zod"]) dependencies[name] = qa.dependencies[name];
await writeFile(
  path.join(output, "package.json"),
  JSON.stringify(
    {
      name: "open-qa-self-hosted-example",
      version: "0.0.0",
      private: true,
      type: "module",
      dependencies,
    },
    null,
    2
  ) + "\n"
);
const source = fileURLToPath(new URL("../examples/self-hosted/", import.meta.url));
for (const file of await readdir(source)) {
  if (file.endsWith(".mjs")) {
    const content = (await readFile(path.join(source, file), "utf8")).replaceAll(
      'from "@corvo/',
      `from "${release.scope}/`
    );
    await writeFile(path.join(output, file), content);
  } else await copyFile(path.join(source, file), path.join(output, file));
}
await writeFile(
  path.join(output, "candidate.json"),
  JSON.stringify({ ...release, checksums }, null, 2) + "\n"
);
execFileSync("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund"], {
  cwd: output,
  stdio: ["ignore", "pipe", "pipe"],
});
console.log(
  "Prepared tarballs, checksums and lockfile; run npm ci, then node accept.mjs in the consumer"
);
