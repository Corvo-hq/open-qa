import { mkdtemp, rm, stat } from "node:fs/promises";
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
  const post = () =>
    POST(
      new Request(origin, {
        method: "POST",
        headers: { host: "127.0.0.1:4312", origin, "content-type": "application/json" },
        body: JSON.stringify({ provider: "openai", auth: "api-key", key }),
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
  const saved = await post();
  expect(saved.status).toBe(200);
  const read = await GET(new Request(origin, { headers: { host: "127.0.0.1:4312" } }), params);
  for (const r of [read, saved]) {
    const data = await r.json();
    expect(data.masks.openai).toBe("…5678");
    expect(JSON.stringify(data)).not.toContain(key);
  }
});
