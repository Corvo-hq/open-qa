import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSession, exchangeNonce } from "./security.mjs";

const fixture = vi.hoisted(() => ({ cookie: "", root: "", socket: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: fixture.cookie }) }),
}));
const session = createSession("fixture");
vi.mock("./local-config", () => ({
  localConfig: () => ({
    ...session,
    qaRoot: fixture.root,
    controlSocket: fixture.socket,
    port: 4312,
  }),
}));
import { GET, POST } from "../app/api/projects/[projectId]/model-settings/route";

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(fixture.root, { recursive: true, force: true });
});
it("requires an authenticated writable loopback session and returns only the masked key", async () => {
  fixture.root = await mkdtemp(join(tmpdir(), "qa-model-api-"));
  const origin = "http://127.0.0.1:4312";
  const key = "sk-proj-fixture-key-5678";
  const params = { params: Promise.resolve({ projectId: "fixture" }) };
  const post = (
    headers: Record<string, string> = {},
    payload: object = { provider: "openai", auth: "api-key", key }
  ) =>
    POST(
      new Request(origin, {
        method: "POST",
        headers: { host: "127.0.0.1:4312", origin, "content-type": "application/json", ...headers },
        body: JSON.stringify(payload),
      }),
      params
    );
  vi.stubEnv("HOSTNAME", "127.0.0.1");
  expect((await post()).status).toBe(403);
  fixture.cookie = exchangeNonce(session, session.nonce)!;
  expect((await post()).status).toBe(403);
  fixture.socket = "fixture-socket";
  vi.stubEnv("HOSTNAME", "0.0.0.0");
  expect((await post()).status).toBe(403);
  await expect(stat(join(fixture.root, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
  vi.stubEnv("HOSTNAME", "127.0.0.1");
  for (const headers of [
    { origin: "" },
    { origin: "https://fixture.invalid" },
    { host: "fixture.invalid" },
    { "sec-fetch-site": "cross-site" },
    { "content-type": "text/plain" },
  ] as Record<string, string>[]) {
    expect((await post(headers)).status).toBe(403);
    await expect(stat(join(fixture.root, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
  }
  const signedCookie = fixture.cookie;
  fixture.cookie = "";
  expect((await post()).status).toBe(403);
  fixture.cookie = signedCookie;
  expect(
    (await GET(new Request(origin, { headers: { host: "fixture.invalid" } }), params)).status
  ).toBe(403);
  await expect(stat(join(fixture.root, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
  const saved = await post();
  const prior = await readFile(join(fixture.root, ".env"));
  for (const change of [
    { key: "sk-proj-synthetic\nQA_FIXTURE=unused" },
    { key: "sk-ant-api03-synthetic" },
    { model: "custom\nextra" },
    { model: "custom#comment" },
  ]) {
    const res = await post({}, { provider: "openai", auth: "api-key", key, ...change });
    expect(res.status).toBe(400);
    expect(await readFile(join(fixture.root, ".env"))).toEqual(prior);
  }
  expect(saved.status).toBe(200);
  const read = await GET(new Request(origin, { headers: { host: "127.0.0.1:4312" } }), params);
  for (const r of [read, saved]) {
    const data = await r.json();
    expect(data.masks.openai).toBe("…5678");
    expect(JSON.stringify(data)).not.toContain(key);
  }
});
