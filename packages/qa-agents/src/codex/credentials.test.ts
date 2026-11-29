import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readInheritedLogin } from "./credentials";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
export function jwt(exp: number) {
  return `header.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.signature`;
}
async function login(value: unknown) {
  const root = await mkdtemp(join(tmpdir(), "qa-codex-login-"));
  roots.push(root);
  await writeFile(join(root, "auth.json"), JSON.stringify(value));
  return root;
}
it("copies only ChatGPT access credentials and leaves the source unchanged", async () => {
  const root = await login({
    auth_mode: "chatgpt",
    tokens: {
      access_token: jwt(7200),
      id_token: "fake-id-token",
      refresh_token: "never-copy-this",
      account_id: "account",
    },
  });
  const before = await readFile(join(root, "auth.json"), "utf8");
  const result = await readInheritedLogin(root, 1800_000, 3600_000);
  expect(JSON.parse(result.authJson)).toEqual({
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      access_token: jwt(7200),
      id_token: "fake-id-token",
      refresh_token: "",
      account_id: "account",
    },
    last_refresh: new Date(3600_000).toISOString(),
  });
  expect(JSON.stringify(result)).not.toContain("never-copy-this");
  expect(await readFile(join(root, "auth.json"), "utf8")).toBe(before);
});
it.each([jwt(4000), jwt(0)])(
  "refuses expiring or expired access credentials",
  async (access_token) => {
    const root = await login({
      auth_mode: "chatgpt",
      tokens: { access_token, id_token: "fake-id" },
    });
    await expect(readInheritedLogin(root, 1800_000, 3600_000)).rejects.toThrow(
      "at least 30 minutes remaining"
    );
  }
);
it.each([
  "malformed-secret-token",
  `h.${Buffer.from("{}").toString("base64url")}.s`,
  `h.${Buffer.from('{"exp":"later"}').toString("base64url")}.s`,
  `h.${Buffer.from('{"exp":1e309}').toString("base64url")}.s`,
])("distinguishes unreadable expiry without quoting credentials", async (access_token) => {
  const root = await login({ auth_mode: "chatgpt", tokens: { access_token, id_token: "fake-id" } });
  const error = await readInheritedLogin(root, 1800_000, 3600_000).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe(
    "Codex access token has no readable expiry; use a supported Codex ChatGPT login"
  );
  expect((error as Error).message).not.toContain(access_token);
});
it("rejects API logins and corrupt files without quoting credential data", async () => {
  const root = await login({ auth_mode: "apikey", OPENAI_API_KEY: "secret-api-key" });
  await expect(readInheritedLogin(root, 1800_000)).rejects.toThrow("ChatGPT subscription login");
  await writeFile(join(root, "auth.json"), "broken-secret-token{");
  await expect(readInheritedLogin(root, 1800_000)).rejects.toThrow("not valid JSON");
  await expect(readInheritedLogin(root, 1800_000)).rejects.not.toThrow("broken-secret-token");
});
it("explains how to log in when auth.json is missing", async () => {
  const root = await login({});
  await rm(join(root, "auth.json"));
  await expect(readInheritedLogin(root, 1800_000)).rejects.toThrow("codex login");
});
