import { mkdtempSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadStageConfig, loadStageEnvironment } from "./config";

const conductorToken = "c".repeat(32);
const valid = {
  port: 0,
  dir: "/tmp/stage",
  conductorToken,
  actorTokens: { alice: "a".repeat(32), bob: "b".repeat(32) },
};

function write(content: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "qa-stage-config-")), "stage.json");
  writeFileSync(file, content);
  return file;
}

describe("loadStageConfig", () => {
  it("defaults the host to loopback", async () => {
    expect(await loadStageConfig(write(JSON.stringify(valid)))).toEqual({
      ...valid,
      host: "127.0.0.1",
    });
  });

  it.each([
    ["a short token", { ...valid, conductorToken: "short" }],
    ["no actors", { ...valid, actorTokens: {} }],
    ["a shared token", { ...valid, actorTokens: { alice: conductorToken } }],
    [
      "two actors with one token",
      { ...valid, actorTokens: { alice: "a".repeat(32), bob: "a".repeat(32) } },
    ],
    ["an unknown field", { ...valid, extra: true }],
    ["a bad port", { ...valid, port: 70000 }],
  ])("rejects %s", async (_name, config) => {
    await expect(loadStageConfig(write(JSON.stringify(config)))).rejects.toThrow(
      /Invalid stage config/
    );
  });

  it("names the file when it is not JSON", async () => {
    const file = write("{");
    await expect(loadStageConfig(file)).rejects.toThrow(`Cannot read stage config ${file}`);
  });
});

describe("loadStageEnvironment", () => {
  it("validates and removes tokens from the environment before child processes start", () => {
    const env = { QA_STAGE_CONFIG: JSON.stringify({ ...valid, headed: true }) };
    expect(loadStageEnvironment(env)).toEqual({ ...valid, host: "127.0.0.1", headed: true });
    expect(env.QA_STAGE_CONFIG).toBeUndefined();
  });
  it.each(["{", JSON.stringify({ ...valid, actorTokens: { alice: "secret-value" } }), undefined])(
    "clears invalid input without exposing tokens: %#",
    (raw) => {
      const env = { QA_STAGE_CONFIG: raw };
      expect(() => loadStageEnvironment(env)).toThrow("Invalid QA_STAGE_CONFIG");
      expect(env.QA_STAGE_CONFIG).toBeUndefined();
    }
  );
});

it("prints only a fixed startup diagnostic for invalid env configuration", async () => {
  const secret = "fake-only-startup-token";
  await expect(
    promisify(execFile)(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), new URL("./main.ts", import.meta.url).pathname],
      {
        env: {
          PATH: process.env.PATH,
          QA_STAGE_CONFIG: JSON.stringify({ ...valid, host: secret }),
        },
      }
    )
  ).rejects.toMatchObject({
    code: 2,
    stdout: "",
    stderr: "QA stage failed to start; check configuration and local browser availability\n",
  });
});
