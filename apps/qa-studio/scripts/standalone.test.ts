import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { sanitizeStandalone } from "./standalone.mjs";

it("removes checkout paths and compiled package metadata without following dependency links", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-archive-"));
  try {
    const file = path.join(root, "required-server-files.json");
    await writeFile(
      file,
      JSON.stringify({
        appDir: "/build/private/apps/qa-studio",
        root: "/build/private",
        name: "@corvo/qa-engine",
      })
    );
    await symlink("missing-target", path.join(root, "link"));
    await sanitizeStandalone(
      root,
      "/build/private",
      new Map([["@corvo/qa-engine", "@candidate/qa-engine"]])
    );
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      appDir: "./apps/qa-studio",
      root: ".",
      name: "@candidate/qa-engine",
    });
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested/.env.production"), "synthetic");
    await expect(sanitizeStandalone(root, "/build/private")).rejects.toThrow("Forbidden file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("removes build paths from file URLs, stack traces and command arguments", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-path-context-"));
  try {
    const file = path.join(root, "runtime.js");
    await writeFile(
      file,
      'file:///app/a.js\nat f (/app/a.js:1:2)\n--root=/app\nPATH=/bin:/app/node_modules/.bin\n"/app:1"'
    );
    await sanitizeStandalone(root, "/app");
    expect(await readFile(file, "utf8")).toBe(
      'file://./a.js\nat f (./a.js:1:2)\n--root=.\nPATH=/bin:./node_modules/.bin\n".:1"'
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects build paths in binary assets regardless of surrounding bytes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-binary-path-"));
  try {
    const file = path.join(root, "runtime.bin");
    const bytes = Buffer.from("\x00X/app-data\x00");
    await writeFile(file, bytes);
    await expect(sanitizeStandalone(root, "/app")).rejects.toThrow(
      "Build path in binary Studio asset"
    );
    expect(await readFile(file)).toEqual(bytes);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("preserves Next module strings and sibling paths for a short checkout root", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-short-path-"));
  try {
    const file = path.join(root, "required-server-files.json");
    const dependency = path.join(root, "node_modules/next/runtime.js");
    const runtime =
      'require("next/dist/server/app-render/app-render"); require("next/dist/app/page");';
    await mkdir(path.dirname(dependency), { recursive: true });
    await writeFile(dependency, runtime);
    await writeFile(
      file,
      JSON.stringify({
        root: "/app",
        appDir: "/app/apps/studio",
        sibling: "/app-data/file",
        nested: "/other/app/file",
      })
    );
    await sanitizeStandalone(root, "/app");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      root: ".",
      appDir: "./apps/studio",
      sibling: "/app-data/file",
      nested: "/other/app/file",
    });
    expect(await readFile(dependency, "utf8")).toBe(runtime);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
