import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

const execute = promisify(execFile);
const root = fileURLToPath(new URL("../../..", import.meta.url));
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: "--trace-deprecation" };
delete env.NODE_NO_WARNINGS;

it("prints only the version through the root pnpm shortcut without warnings", async () => {
  const { stdout, stderr } = await execute("pnpm", ["--silent", "qa", "--version"], {
    cwd: root,
    env,
    timeout: 15_000,
  });
  expect(stdout).toBe(`${pkg.version}\n`);
  expect(stderr).toBe("");
});

it("prints only the version when launched outside the repository", async () => {
  const { stdout, stderr } = await execute(cli, ["--version"], {
    cwd: tmpdir(),
    env,
    timeout: 15_000,
  });
  expect(stdout).toBe(`${pkg.version}\n`);
  expect(stderr).toBe("");
});

it("validates fixture flows through the CLI", async () => {
  const { stdout, stderr } = await execute(
    cli,
    ["validate", "apps/qa/fixtures/flows/changelog.flow.yaml", "--root", "apps/qa/fixtures/flows"],
    { cwd: root, env, timeout: 15_000 }
  );
  expect(stdout).toBe("validated 1 flows\n");
  expect(stderr).toBe("");
});

it("validates and lints named targets, rejecting unknown target fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qa-cli-targets-"));
  try {
    await writeFile(
      join(directory, "smoke.flow.yaml"),
      "key: demo\nname: Demo\nstory: A visitor checks the welcome page.\nactors: { visitor: {} }\nviews: {}\nsteps: [{ do: Read }]\n"
    );
    for (const command of ["validate", "lint"]) {
      await writeFile(
        join(directory, "config.yaml"),
        "targets: { local: { url: 'http://localhost:3000', allow: [localhost] } }\n"
      );
      await expect(
        execute(cli, [command, directory, "--root", directory], { timeout: 15_000 })
      ).resolves.toHaveProperty("stdout");
      await writeFile(
        join(directory, "config.yaml"),
        "targets: { local: { url: 'http://localhost:3000', allow: [localhost], typo: true } }\n"
      );
      await expect(
        execute(cli, [command, directory, "--root", directory], { timeout: 15_000 })
      ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("config.yaml") });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it.each([
  [["validate", "does-not-exist"], "not found: "],
  [["validate", "apps/qa/fixtures/flows"], "--root"],
])("reports actionable path errors for %j", async (args, message) => {
  await expect(execute(cli, args, { cwd: root, env, timeout: 15_000 })).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(message),
  });
});

it("rejects an empty root with a nonzero exit code", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qa-cli-empty-"));
  try {
    await expect(
      execute(cli, ["validate", directory, "--root", directory], {
        cwd: root,
        env,
        timeout: 15_000,
      })
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("no flows found") });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("runs the documented success commands", async () => {
  for (const file of ["apps/qa/AGENTS.md", "apps/qa/docs/flow-schema.md"]) {
    const content = (await readFile(join(root, file), "utf8")).split("To demonstrate")[0];
    const commands = content
      .split("\n")
      .filter((line) => line.startsWith("pnpm --silent qa validate"));
    for (const command of commands) {
      const { stdout, stderr } = await execute("pnpm", command.split(" ").slice(1), {
        cwd: root,
        env,
        timeout: 15_000,
      });
      expect(stdout).toMatch(/validated [1-3] flows/);
      expect(stderr).toBe("");
    }
  }
}, 30_000);

it.each([
  ["schema", "views: { web: { surface: typo } }", /schema .*unknown surface/],
  [
    "compile",
    "actors: { visitor: { kind: system, count: 2 }, user: {} }",
    /compile .*system actor count greater than 1/,
  ],
  ["unknown-step", "steps: [{ do: Read, after: missing }]", /schema .*unknown step id missing/],
  [
    "cycle",
    "steps: [{ id: first, do: Read, after: last }, { id: last, do: Read }]",
    /compile .*waits for later step/,
  ],
])("rejects %s errors with source positions", async (_name, override, message) => {
  const directory = await mkdtemp(join(tmpdir(), "qa-cli-invalid-"));
  const file = join(directory, "broken.flow.yaml");
  try {
    await writeFile(
      file,
      `key: demo\nname: Demo\nstory: A visitor reads changes before signing up.\nactors: { visitor: {} }\nviews: {}\nsteps: [{ do: Read }]\n${override}\n`.replace(
        override.startsWith("views:")
          ? "views: {}\n"
          : override.startsWith("actors:")
            ? "actors: { visitor: {} }\n"
            : "steps: [{ do: Read }]\n",
        ""
      )
    );
    const failure = execute(cli, ["validate", file, "--root", directory], {
      cwd: root,
      env,
      timeout: 15_000,
    });
    await expect(failure).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(message),
    });
    await expect(failure).rejects.toMatchObject({
      stderr: expect.stringMatching(/broken\.flow\.yaml:\d+:\d+ /),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps lint warnings successful unless strict and defaults to .qa", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qa-cli-lint-"));
  try {
    await mkdir(join(directory, ".qa"));
    await writeFile(
      join(directory, ".qa/demo.flow.yaml"),
      "key: demo\nname: Demo\nstory: Tiny\nactors: { visitor: {} }\nviews: {}\nsteps: [{ do: Read }]\n"
    );
    const { stdout, stderr } = await execute(cli, ["lint"], {
      cwd: directory,
      env,
      timeout: 15_000,
    });
    expect(stdout).toBe("linted 1 flows, 2 warnings\n");
    expect(stderr).toMatch(/demo\.flow\.yaml:3:8 story-length /);
    expect(stderr).toContain("require-expect");
    await expect(
      execute(cli, ["lint", "--strict"], { cwd: directory, env, timeout: 15_000 })
    ).rejects.toMatchObject({ code: 1 });
    await expect(
      execute(cli, ["validate"], { cwd: directory, env, timeout: 15_000 })
    ).resolves.toMatchObject({ stdout: "validated 1 flows\n", stderr: "" });
    await writeFile(join(directory, ".qa/demo.flow.yaml"), "key: bad\n");
    await expect(
      execute(cli, ["lint"], { cwd: directory, env, timeout: 15_000 })
    ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("schema") });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it.each(["flow", "config", "suite", "parent", "root"])(
  "rejects an external %s symlink without disclosing target fields",
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), "qa-cli-symlink-"));
    const qa = join(directory, ".qa");
    const outside = join(directory, "outside");
    const secret = "PRIVATE_FIELD_MUST_NOT_APPEAR";
    try {
      await mkdir(outside);
      await writeFile(join(outside, "secret.yaml"), `${secret}: private-value\n`);
      await writeFile(join(outside, "evil.flow.yaml"), `${secret}: private-value\n`);
      if (kind === "root") await symlink(outside, qa);
      else await mkdir(qa);
      const file = join(qa, "evil.flow.yaml");
      if (kind === "flow") await symlink(join(outside, "secret.yaml"), file);
      else if (kind !== "root" && kind !== "parent") {
        await writeFile(file, "key: demo\n");
        await symlink(
          join(outside, "secret.yaml"),
          join(qa, kind === "config" ? "config.yaml" : "_suite.yaml")
        );
      }
      if (kind === "parent") await symlink(outside, join(qa, "linked"));
      for (const command of ["validate", "lint"]) {
        const target = kind === "parent" ? join(qa, "linked/evil.flow.yaml") : file;
        const result = execute(cli, [command, target, "--root", qa], {
          cwd: root,
          env,
          timeout: 15_000,
        });
        await expect(result).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining("schema $: symlinks are not supported"),
        });
        await expect(result).rejects.toMatchObject({
          stderr: expect.not.stringContaining(secret),
        });
        if (kind === "config" || kind === "suite" || kind === "root" || kind === "parent") {
          const directoryTarget = kind === "parent" ? join(qa, "linked") : qa;
          const directoryResult = execute(cli, [command, directoryTarget, "--root", qa], {
            cwd: root,
            env,
            timeout: 15_000,
          });
          await expect(directoryResult).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining("symlinks are not supported"),
          });
          await expect(directoryResult).rejects.toMatchObject({
            stderr: expect.not.stringContaining(secret),
          });
        }
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000
);
