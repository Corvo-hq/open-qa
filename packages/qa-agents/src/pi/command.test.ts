import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { defaultPiCommand } from "./command";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each(["string", "map"])(
  "uses the dependency's %s bin and preserves its symlink entry",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "qa-pi-command-"));
    roots.push(root);
    await mkdir(join(root, "dist"));
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        name: "@earendil-works/pi-coding-agent",
        bin: kind === "string" ? "pi-alias" : { pi: "pi-alias" },
      })
    );
    const target = join(root, "real-cli");
    await writeFile(target, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const alias = join(root, "pi-alias");
    await symlink(target, alias);
    const resolveEntry = () => pathToFileURL(join(root, "dist/index.js")).href;
    expect(await defaultPiCommand(resolveEntry)).toBe(alias);
    await chmod(target, 0o600);
    expect(await defaultPiCommand(resolveEntry)).toBe("pi");
    await rm(target);
    expect(await defaultPiCommand(resolveEntry)).toBe("pi");
  }
);

it("falls back to PATH when the dependency cannot be resolved", async () => {
  expect(
    await defaultPiCommand(() => {
      throw new Error("Not installed");
    })
  ).toBe("pi");
});
