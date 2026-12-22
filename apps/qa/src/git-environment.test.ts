import { expect, it, vi } from "vitest";
import { sourceVersions } from "./execution-snapshot";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
it("honors global Git ignore configuration in execution snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-git-env-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=qa@example.invalid",
        "-c",
        "user.name=QA",
        "commit",
        "-qm",
        "fixture",
        "--allow-empty",
      ],
      { cwd: root }
    );
    await writeFile(join(root, ".git", "ignores"), "scratch.txt\n");
    await writeFile(join(root, "scratch.txt"), "fixture");
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.excludesfile");
    vi.stubEnv("GIT_CONFIG_VALUE_0", join(root, ".git", "ignores"));
    expect((await sourceVersions(root)).dirty).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("preserves unrelated Git environment and strips canonical keys and custom aliases", async () => {
  const { gitEnvironment } = await import("./git-environment");
  vi.stubEnv("OPENAI_API_KEY", "synthetic-primary");
  vi.stubEnv("OQA_KEY_COPY", "synthetic-primary");
  vi.stubEnv("OQA_HEAL", "synthetic-heal");
  vi.stubEnv("GIT_CONFIG_COUNT", "2");
  try {
    const env = gitEnvironment(["synthetic-heal"]);
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("OQA_KEY_COPY");
    expect(env).not.toHaveProperty("OQA_HEAL");
    expect(env.GIT_CONFIG_COUNT).toBe("2");
  } finally {
    vi.unstubAllEnvs();
  }
});
