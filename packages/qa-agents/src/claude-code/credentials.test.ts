import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readInheritedLogin } from "./credentials";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "claude-login-test-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));
const write = (value: unknown) =>
  writeFile(path.join(dir, ".credentials.json"), JSON.stringify(value));

it("returns only the access token of a login that outlives the run", async () => {
  await write({
    claudeAiOauth: { accessToken: "access", refreshToken: "refresh", expiresAt: 3_600_000 },
  });
  expect(await readInheritedLogin(dir, 60_000, 0)).toEqual({
    accessToken: "access",
    expiresAt: 3_600_000,
  });
});

it("refuses a token that expires before the run could finish", async () => {
  await write({ claudeAiOauth: { accessToken: "access", expiresAt: 10 * 60_000 } });
  await expect(readInheritedLogin(dir, 15 * 60_000, 0)).rejects.toThrow(
    "expires in 10 min, less than this run may take"
  );
});

it("explains a missing or non-subscription login", async () => {
  await expect(readInheritedLogin(dir, 0)).rejects.toThrow("No Claude Code login at");
  await write({ other: true });
  await expect(readInheritedLogin(dir, 0)).rejects.toThrow("no Claude subscription login");
  await writeFile(path.join(dir, ".credentials.json"), "{");
  await expect(readInheritedLogin(dir, 0)).rejects.toThrow("not valid JSON");
});

it("keeps a token in a corrupted credentials file out of the error", async () => {
  await writeFile(
    path.join(dir, ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":FAKE-SUBSCRIPTION-TOKEN-123456}}'
  );
  const error = await readInheritedLogin(dir, 0).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(Error);
  expect(inspect(error)).not.toContain("FAKE-SUBSC");
  expect((error as Error).cause).toBeUndefined();
});
