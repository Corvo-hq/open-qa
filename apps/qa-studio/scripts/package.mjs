import { stripBuildKeys } from "./runtime-keys.mjs";
import { cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { sanitizeStandalone } from "./standalone.mjs";
import { protocol } from "./manifest.mjs";
const execute = promisify(execFile);
export async function packageStudio(root, destination, version, names) {
  if ((await readdir(root)).some((name) => name.startsWith(".env")))
    throw new Error("Remove local env files before building a Studio distribution");
  await mkdir(destination, { recursive: true });
  await execute(process.execPath, ["scripts/build.mjs"], {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  });
  await stripBuildKeys(path.join(root, ".next"));
  for (const file of [
    "scripts/runtime-keys.mjs",
    "scripts/launch.mjs",
    "scripts/manifest.mjs",
    "scripts/unpack.mjs",
    "scripts/demo-data.mjs",
    "scripts/run-fixture.mjs",
    "scripts/multi-view-fixture.mjs",
    "src/files.mjs",
    "src/security.mjs",
    "src/launch-support.mjs",
    "src/parent-watch.mjs",
    "src/ui/SHADCN-LICENSE.txt",
  ]) {
    await mkdir(path.dirname(path.join(destination, file)), { recursive: true });
    await cp(path.join(root, file), path.join(destination, file));
  }
  await cp(path.join(root, "scripts/demo-assets"), path.join(destination, "scripts/demo-assets"), {
    recursive: true,
  });
  await mkdir(path.join(destination, "runtime"));
  const standalone = path.join(destination, ".standalone");
  await cp(path.join(root, ".next/standalone"), standalone, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const source = path.resolve(root, "../..");
  async function licenses(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some((entry) => entry.name === "package.json")) {
      const original = path.join(source, path.relative(standalone, directory));
      for (const entry of await readdir(original, { withFileTypes: true })) {
        if (entry.isFile() && /^(license|licence|copying|notice)(\.|$)/i.test(entry.name))
          await cp(path.join(original, entry.name), path.join(directory, entry.name));
      }
    }
    for (const entry of entries)
      if (entry.isDirectory()) await licenses(path.join(directory, entry.name));
  }
  await licenses(standalone);
  await writeFile(
    path.join(standalone, "apps/qa-studio/package.json"),
    JSON.stringify({ name: "open-qa-studio-runtime", version, private: true, type: "module" })
  );
  await rm(path.join(standalone, "apps/qa-studio/app"), { recursive: true, force: true });
  const server = path.join(standalone, "apps/qa-studio/server.js");
  await writeFile(
    server,
    (await readFile(server, "utf8")).replaceAll(JSON.stringify(source), "dir")
  );
  for (const name of ["geist", "@rrweb/replay", "react", "react-dom"]) {
    const directory = path.join(
      root,
      "node_modules",
      name === "@rrweb/replay" ? "@corvo/qa-replay/node_modules/@rrweb/replay" : name
    );
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && /^(license|licence|copying|notice)(\.|$)/i.test(entry.name)) {
        const target = path.join(destination, "runtime/licenses", name);
        await mkdir(target, { recursive: true });
        await cp(path.join(directory, entry.name), path.join(target, entry.name));
      }
    }
  }
  await sanitizeStandalone(standalone, source, names);
  await execute("tar", [
    "-czf",
    path.join(destination, "runtime/standalone.tar.gz"),
    "-C",
    standalone,
    ".",
  ]);
  await rm(standalone, { recursive: true });
  const digest = createHash("sha256")
    .update(await readFile(path.join(destination, "runtime/standalone.tar.gz")))
    .digest("hex");
  await writeFile(
    path.join(destination, "studio-manifest.json"),
    JSON.stringify({
      protocol,
      fingerprint: digest,
      version,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      distribution: true,
    }) + "\n"
  );
}
