import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCli } from "./cli-program";
import { QaRemoteClient, remoteRunCommand, authCommand } from "./remote-command";

afterEach(() => {
  process.exitCode = 0;
});
const env = {
  QA_SERVER_URL: "https://qa.example.test",
  QA_PROJECT_ID: "demo",
  QA_IDENTITY_TOKEN: "fake-identity-token",
};
describe("remote QA CLI", () => {
  it.each([404, 503, 401, 403, 500])(
    "only treats unavailable history (%i) as unknown",
    async (status) => {
      const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
        init?.method === "GET"
          ? new Response("unavailable", { status })
          : Response.json({
              schemaVersion: 1,
              projectId: "demo",
              id: "batch-1",
              trigger: "developer",
              createdAt: new Date().toISOString(),
              request: JSON.parse(String(init?.body)),
            })
      );
      const output = vi.fn();
      const run = remoteRunCommand(
        "smoke",
        { acceptEstimate: true },
        { client: new QaRemoteClient({}, env, fetcher), output }
      );
      if ([404, 503].includes(status)) {
        await expect(run).resolves.toBe(0);
        expect(output).toHaveBeenCalledWith("Estimate smoke: no measured history");
        expect(fetcher.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true);
      } else {
        await expect(run).rejects.toThrow(`(${status})`);
        expect(fetcher).toHaveBeenCalledTimes(1);
      }
    }
  );
  it("reads confirmation thresholds from local config for a published remote flow", async () => {
    const root = await mkdtemp(join(tmpdir(), "qa-remote-config-"));
    try {
      await writeFile(join(root, "config.yaml"), "confirmAbove:\n  actions: 1\n  usd: 0.1\n");
      const fetcher = vi.fn<typeof fetch>(async () =>
        Response.json({
          samples: [
            {
              inputTokens: 1,
              outputTokens: 1,
              actions: 2,
              minutes: 1,
              e2bMinutes: 0,
              costUsd: 0.2,
            },
          ],
        })
      );
      await expect(
        remoteRunCommand(
          "smoke",
          { root, retries: 0, modelAccess: "team" },
          { client: new QaRemoteClient({}, env, fetcher), output: vi.fn(), interactive: false }
        )
      ).rejects.toThrow("--accept-estimate");
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("blocks costly personal API runs before submission unless explicitly accepted", async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === "GET")
        return Response.json({
          samples: [
            { inputTokens: 1, outputTokens: 1, actions: 1, minutes: 1, e2bMinutes: 1, costUsd: 6 },
          ],
        });
      return Response.json({
        schemaVersion: 1,
        projectId: "demo",
        id: "batch-1",
        trigger: "developer",
        createdAt: new Date().toISOString(),
        request: JSON.parse(String(init?.body)),
      });
    });
    const deps = {
      client: new QaRemoteClient({}, env, fetcher),
      interactive: false,
      output: vi.fn(),
    };
    await expect(
      remoteRunCommand("smoke", { runtime: "pi", modelAccess: "personal", retries: 0 }, deps)
    ).rejects.toThrow("--accept-estimate");
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
    await remoteRunCommand(
      "smoke",
      { runtime: "pi", modelAccess: "personal", retries: 0, acceptEstimate: true },
      deps
    );
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    await remoteRunCommand(
      "smoke",
      { runtime: "claude-code", modelAccess: "personal", retries: 0 },
      deps
    );
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
  });

  it("submits a published ID without local file/engine work and prints a recoverable key first", async () => {
    const output: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/usage?flow=smoke")) return Response.json({ samples: [] });
      expect(output).toContain("Idempotency key: stable-key");
      expect(String(url)).toBe("https://qa.example.test/projects/demo/batches");
      expect(init?.headers).toMatchObject({
        "CF-Access-JWT-Assertion": "fake-identity-token",
        "Idempotency-Key": "stable-key",
        "X-QA-Request": "1",
      });
      expect(init?.redirect).toBe("error");
      expect(JSON.parse(String(init?.body))).toEqual({
        flows: ["smoke"],
        target: "local",
        runtime: "pi",
        modelAccess: "team",
        retries: 0,
      });
      return Response.json({
        schemaVersion: 1,
        projectId: "demo",
        id: "batch-1",
        trigger: "developer",
        createdAt: new Date().toISOString(),
        request: JSON.parse(String(init?.body)),
      });
    });
    await createCli({
      remoteRun: (flow, options) =>
        remoteRunCommand(flow, options, {
          client: new QaRemoteClient({}, env, fetcher),
          output: (line) => output.push(line),
        }),
    }).parseAsync(
      [
        "run",
        "smoke",
        "--remote",
        "--runtime",
        "pi",
        "--model-access",
        "team",
        "--retries",
        "0",
        "--idempotency-key",
        "stable-key",
      ],
      { from: "user" }
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(output.at(-1)).toBe("Batch queued: batch-1");
  });
  it("connects from stdin, shows safe status and revokes a runtime through Commander", async () => {
    const calls: { path: string; init?: RequestInit }[] = [];
    const output: string[] = [];
    const client = new QaRemoteClient({}, env, async (url, init) => {
      calls.push({ path: new URL(String(url)).pathname, init });
      return Response.json(
        init?.method === "GET"
          ? { credentials: [{ id: "pi", state: "connected", expiresAt: null }] }
          : { state: "ok" }
      );
    });
    const cli = () =>
      createCli({
        auth: (action, kind, options) =>
          authCommand(action, kind, options, {
            client,
            input: async () => "sk-proj-fake-model-secret-sentinel-K54\n",
            output: (line) => output.push(line),
          }),
      });
    await cli().parseAsync(["auth", "connect", "openai-key", "--runtime", "pi"], { from: "user" });
    await cli().parseAsync(["auth", "status"], { from: "user" });
    await cli().parseAsync(["auth", "revoke", "pi"], { from: "user" });
    expect(calls.map((call) => [call.path, call.init?.method])).toEqual([
      ["/projects/demo/credentials", "POST"],
      ["/projects/demo/credentials", "GET"],
      ["/projects/demo/credentials/pi", "DELETE"],
    ]);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      kind: "openai-key",
      runtime: "pi",
      token: "sk-proj-fake-model-secret-sentinel-K54",
      expiresAt: null,
    });
    expect(output.join("\n")).toContain("pi: connected");
    expect(output.join("\n")).not.toContain("fake-model-secret");
  });
  it("refuses unsafe endpoints and local-only options; hides server and transport error bodies", async () => {
    for (const server of [
      "http://remote.example.test",
      "https://alice:secret@qa.test",
      "https://qa.test?token=fake",
    ])
      expect(() => new QaRemoteClient({ server }, env)).toThrow();
    const client = new QaRemoteClient(
      {},
      env,
      async () => new Response("fake-secret-sentinel", { status: 403 })
    );
    await expect(client.call("/batches")).rejects.toThrow("QA server rejected request (403)");
    const failed = new QaRemoteClient({}, env, async () => {
      throw new Error("fake-secret-sentinel");
    });
    await expect(failed.call("/batches")).rejects.toThrow("retry with the same idempotency key");
    await expect(remoteRunCommand("smoke", { headed: true }, { client })).rejects.toThrow(
      "published flow IDs"
    );
    await expect(remoteRunCommand("smoke", { modelAccess: "typo" }, { client })).rejects.toThrow(
      "personal or team"
    );
    await expect(
      authCommand(
        "connect",
        "openai-key",
        { runtime: "claude-code" },
        { client, input: async () => "fake-secret" }
      )
    ).rejects.toThrow("Invalid credential");
    await expect(authCommand("revoke", "claude", {}, { client })).rejects.toThrow(
      "Revoke requires a runtime: claude-code or pi"
    );
  });
});
