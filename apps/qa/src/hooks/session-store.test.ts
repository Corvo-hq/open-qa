import { execFile } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { FileSessionStore } from "./session-store.ts";
import { SessionCache } from "./session-cache.ts";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-session-"));
  directories.push(root);
  const directory = join(root, "sessions");
  return { root, directory, store: new FileSessionStore(directory) };
}
const key = JSON.stringify(["https://staging.example.test", "qa@example.test"]);
const session = () => ({
  expiresAt: Date.now() + 3_600_000,
  storageState: { cookies: [{ value: "fake-session" }], origins: [] },
});

describe("private session files", () => {
  it("reuses the default home cache from a separate process outside the project", async () => {
    const { root } = await fixture();
    const project = join(root, "project");
    await mkdir(project);
    const module = new URL("./session-cache.ts", import.meta.url).href;
    const script = join(root, "probe.mts");
    await writeFile(
      script,
      `import { SessionCache } from ${JSON.stringify(module)};
      const value = await new SessionCache().getOrCreate("https://staging.example.test", "qa@example.test", async () => {
        if (process.argv[2] === "reuse") throw new Error("Unexpected login");
        return ${JSON.stringify(session())};
      });
      if (value.storageState.cookies[0].value !== "fake-session") throw new Error("Wrong session");`
    );
    const run = promisify(execFile);
    const tsx = import.meta.resolve("tsx");
    for (const mode of ["create", "reuse"])
      await run(process.execPath, ["--import", tsx, script, mode], {
        cwd: project,
        env: { PATH: process.env.PATH, HOME: root },
      });
    const directory = join(root, ".open-qa/sessions");
    const files = await readdir(directory);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.json$/);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, files[0]))).mode & 0o777).toBe(0o600);
    expect(await readdir(project)).toEqual([]);
  }, 20_000);

  it("rejects public files, public directories, symlinks and malformed data", async () => {
    const { root, directory, store } = await fixture();
    await store.write(key, session());
    const path = join(directory, (await readdir(directory))[0]);
    await chmod(path, 0o644);
    await expect(store.read(key)).rejects.toThrow(
      `Cannot read private session cache: ${path}. Delete this file and retry.`
    );
    await chmod(path, 0o600);
    await chmod(directory, 0o755);
    await expect(store.read(key)).rejects.toThrow("0700");
    await expect(store.write(key, session())).rejects.toThrow("0700");
    await chmod(directory, 0o700);
    await writeFile(path, "not json");
    await expect(store.read(key)).rejects.toThrow(
      `Cannot read private session cache: ${path}. Delete this file and retry.`
    );
    await rm(path);
    const outside = join(root, "outside");
    await writeFile(outside, JSON.stringify(session()), { mode: 0o600 });
    await symlink(outside, path);
    await expect(store.read(key)).rejects.toThrow(
      `Cannot read private session cache: ${path}. Delete this file and retry.`
    );
    const linked = join(root, "linked");
    await symlink(directory, linked);
    await expect(new FileSessionStore(linked).read(key)).rejects.toThrow("0700");
  });

  it("atomically replaces complete JSON and leaves no temporary files", async () => {
    const { directory, store } = await fixture();
    await store.write(key, session());
    const path = join(directory, (await readdir(directory))[0]);
    for (let version = 0; version < 5; version++) {
      const next = { ...session(), storageState: { version, large: "x".repeat(100_000) } };
      await Promise.all([
        store.write(key, next),
        (async () => {
          for (let i = 0; i < 5; i++)
            expect(JSON.parse(await readFile(path, "utf8"))).toHaveProperty("expiresAt");
        })(),
      ]);
      expect(await store.read(key)).toEqual(next);
    }
    expect(await readdir(directory)).toHaveLength(1);
  });

  it("refreshes expired persisted sessions and writes nothing after a failed or canceled login", async () => {
    const { directory, store } = await fixture();
    let now = Date.now();
    await store.write(key, { ...session(), expiresAt: now - 1 });
    const cache = new SessionCache(() => now, store);
    await expect(
      cache.getOrCreate("https://staging.example.test", "qa@example.test", async () => {
        throw new Error("Login failed");
      })
    ).rejects.toThrow("Login failed");
    expect(await readdir(directory)).toEqual([]);
    const controller = new AbortController();
    await expect(
      cache.getOrCreate(
        "https://staging.example.test",
        "qa@example.test",
        async () => {
          controller.abort();
          return session();
        },
        controller.signal
      )
    ).rejects.toThrow();
    expect(await readdir(directory)).toEqual([]);
    await expect(store.write(key, session(), AbortSignal.abort())).rejects.toThrow();
    expect(await readdir(directory)).toEqual([]);
    now += 1;
    const fresh = session();
    expect(
      await cache.getOrCreate("https://staging.example.test", "qa@example.test", async () => fresh)
    ).toEqual(fresh);
  });
});

it("reads and invalidates only the configured session directory", async () => {
  const { root } = await fixture();
  const oldDirectory = join(root, "legacy");
  const newDirectory = join(root, "neutral");
  const old = new FileSessionStore(oldDirectory);
  const current = new FileSessionStore(newDirectory);
  const previous = session();
  await old.write(key, previous);
  expect(await current.read(key)).toBeUndefined();
  const next = { ...previous, expiresAt: previous.expiresAt + 1 };
  await current.write(key, next);
  expect(await current.read(key)).toEqual(next);
  expect(await old.read(key)).toEqual(previous);
  await current.remove(key);
  expect(await old.read(key)).toEqual(previous);
  expect(await current.read(key)).toBeUndefined();
  await old.write(key, previous);
  await chmod(oldDirectory, 0o755);
  expect(await current.read(key)).toBeUndefined();
});
