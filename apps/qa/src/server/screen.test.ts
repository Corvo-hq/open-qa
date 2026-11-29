import { afterEach, expect, it, vi } from "vitest";
import { createQaServer, type QaServerOptions } from "./app";

afterEach(() => vi.unstubAllGlobals());
it("keeps capability inside the proxy and authorizes every frame by owning project/run", async () => {
  let finished = false;
  const access = { url: "https://4101-fake.e2b.app/watch", token: "a".repeat(64) };
  const screenAccess = vi.fn(async () => access);
  const run = vi.fn(async (id: string) =>
    id === "run" ? { id, ...(finished ? { result: { verdict: "passed" } } : {}) } : undefined
  );
  const frames = [{ view: "alice.web", png: "fake-png" }];
  const requestStage = vi.fn(async () => Response.json(frames));
  vi.stubGlobal("fetch", requestStage);
  const app = createQaServer({
    auth: {
      proxy: {
        verify: async () => ({
          iss: "https://fake.test",
          sub: "reader",
          exp: Date.now() / 1000 + 3600,
          email: "reader@example.test",
          email_verified: true,
        }),
        emailVerification: { "https://fake.test": { claim: "email_verified" } },
        users: { "reader@example.test": { project: ["read"], submitOnly: ["submit"] } },
      },
    },
    repository: (() => ({ run })) as unknown as QaServerOptions["repository"],
    credentials: () => {
      throw new Error("unused");
    },
    screenAccess,
  });
  const request = (project = "project", id = "run", auth = true, suffix = "") =>
    app.request(`/projects/${project}/runs/${id}/screen${suffix}`, {
      headers: auth ? { "cf-access-jwt-assertion": "fake" } : {},
    });
  for (const suffix of ["", "/frames"]) {
    expect((await request("project", "run", false, suffix)).status).toBe(401);
    expect((await request("unknown", "run", true, suffix)).status).toBe(403);
    expect((await request("submitOnly", "run", true, suffix)).status).toBe(403);
    expect((await request("project", "missing", true, suffix)).status).toBe(404);
  }
  expect(screenAccess).not.toHaveBeenCalled();
  expect(requestStage).not.toHaveBeenCalled();
  const response = await request();
  expect(response.headers.get("cache-control")).toContain("no-store");
  const body = await response.text();
  expect(JSON.parse(body)).toEqual({ available: true });
  expect(body).not.toContain(access.token);
  expect(body).not.toContain(access.url);
  expect(screenAccess.mock.calls[0]).toEqual(["project", "run"]);
  const frameResponse = await request("project", "run", true, "/frames");
  expect(await frameResponse.json()).toEqual(frames);
  expect(requestStage).toHaveBeenCalledWith(
    `${access.url}/frames`,
    expect.objectContaining({
      headers: { Authorization: `Bearer ${access.token}` },
      redirect: "error",
    })
  );
  finished = true;
  screenAccess.mockClear();
  expect(await (await request()).json()).toEqual({ available: false });
  expect((await request("project", "run", true, "/frames")).status).toBe(404);
  expect(screenAccess).not.toHaveBeenCalled();
});
