import { PassThrough } from "node:stream";
import { serveAgentWorker } from "@corvo/qa-agents";
import type { AgentStartOptions, AgentRuntime } from "@corvo/qa-engine";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { ScriptedRuntime } from "@corvo/qa-engine/testing";
import { readExecutionSnapshot } from "@corvo/qa-engine";
import { runCommand } from "./run-command";
import { FileRunStore } from "./adapters/file-run-store";
import { sandboxesPruneCommand } from "./sandboxes-command";
import type { QaE2bClient } from "./adapters/e2b-client";

it.each(["host", "stage"] as const)(
  "runs a multi-actor flow with agent at %s through fake E2B, isolates credentials and prunes only its batch",
  async (agentAt) => {
    const root = await mkdtemp(join(tmpdir(), "qa-e2b-run-"));
    const server = createServer();
    let endpoint = "";
    let closed: Promise<void> | undefined;
    const close = () =>
      (closed ??= new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }));
    vi.stubEnv("QA_E2B_API_KEY", "fake-qa-key");
    vi.stubEnv("QA_STAGE_IMAGE_TAG", "a".repeat(20));
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "host-subscription-sentinel");
    const remoteValues: string[][] = [];
    let launchConfig = "";
    const agentConfigs: AgentStartOptions[] = [];
    const scripted = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
    const hostRuntime: AgentRuntime = {
      id: "claude-code",
      start: vi.fn(scripted.start.bind(scripted)),
    };
    const metadata: Record<string, string> = {};
    const kill = vi.fn(async () => {
      await close();
    });
    const client: QaE2bClient = {
      create: vi.fn(async (_template, options) => {
        Object.assign(metadata, options.metadata);
        return {
          id: "qa-sandbox",
          get endpoint() {
            return endpoint;
          },
          async start(config: Record<string, unknown>) {
            launchConfig = JSON.stringify(config);
            remoteValues.push(config.redactions as string[]);
            server.on("request", async (req, res) => {
              if (req.headers.authorization !== `Bearer ${config.conductorToken}`) {
                res.writeHead(401).end();
                return;
              }
              if (req.url?.startsWith("/events")) {
                res.writeHead(200, { "content-type": "text/event-stream" });
                res.write(": connected\n\n");
                return;
              }
              const chunks = [];
              for await (const chunk of req) chunks.push(chunk);
              const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
              if (req.url === "/redactions") remoteValues.push(body.values);
              const value =
                req.url === "/health"
                  ? { status: "ready", t: 0 }
                  : req.url === "/artifacts/flush"
                    ? { artifacts: [] }
                    : req.url === "/redactions"
                      ? { ok: true }
                      : req.url === "/expect"
                        ? { passed: true, evidence: {} }
                        : body;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(value));
            });
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            const address = server.address();
            if (!address || typeof address === "string")
              throw new Error("Fixture failed to listen");
            endpoint = `http://127.0.0.1:${address.port}`;
          },
          async startAgent(config: AgentStartOptions) {
            agentConfigs.push(config);
            const input = new PassThrough();
            const output = new PassThrough();
            const worker = serveAgentWorker(
              { id: "claude-code", start: scripted.start.bind(scripted) },
              config,
              input,
              output
            ).finally(() => output.end());
            return {
              output: (async function* () {
                for await (const chunk of output) yield String(chunk);
              })(),
              send: async (message: string) => {
                input.write(message);
              },
              close: async () => {
                input.end();
                await worker;
              },
            };
          },
          setTimeout: vi.fn(async () => {}),
          read: vi.fn(),
          kill,
        };
      }),
      async *list() {
        yield { id: "qa-sandbox", metadata };
        yield { id: "foreign-batch", metadata: { ...metadata, batchId: "other" } };
      },
      kill: vi.fn(async () => {}),
    };
    try {
      await writeFile(
        join(root, "config.yaml"),
        "projectId: fake-project\ntimeZone: UTC\ntargets: { local: { url: 'https://example.test', allow: [example.test], systems: { secrets: { api: QA_SELECTED_TOKEN } } } }\n"
      );
      await writeFile(
        join(root, ".env.local"),
        "QA_SELECTED_TOKEN=selected-stage-sentinel\nQA_UNUSED_API_KEY=unrelated-inventory-sentinel\n",
        { mode: 0o600 }
      );
      await writeFile(
        join(root, "smoke.flow.yaml"),
        "key: e2b.smoke\ntier: T1\nname: E2B assembly\nstory: Verify stage assembly\nrecord: []\nactors: { visitor: { views: [web] }, colleague: { views: [other] } }\nviews: { web: { surface: web }, other: { surface: web } }\nsteps: [{ actor: visitor, do: Finish, expect: [{ web.visible: { text: Hello } }] }, { actor: colleague, do: Finish, expect: [{ web.visible: { text: Hello } }] }]\n"
      );
      await expect(
        runCommand(root, { root, executor: "e2b", maxViews: "1" }, { e2bClient: client })
      ).rejects.toThrow("exceeds the selected view limit");
      expect(client.create).not.toHaveBeenCalled();
      const code = await runCommand(
        root,
        {
          root,
          executor: "e2b",
          retries: 0,
          maxViews: "2",
          ...(agentAt === "host" && { e2bSize: "l" }),
          ...(agentAt === "stage" ? { agentAt, modelAccess: "env" } : {}),
        },
        {
          e2bClient: client,
          credentials: {
            resolve: async () => ({
              mode: "env",
              env: {
                CLAUDE_CODE_OAUTH_TOKEN: "host-resolved-sentinel",
                ...(agentAt === "stage"
                  ? {
                      ANTHROPIC_API_KEY: "selected-model-sentinel",
                      QA_UNUSED_TOKEN: "unrelated-inventory-sentinel",
                    }
                  : {}),
              },
            }),
          },
          runtime: hostRuntime,
          output: () => {},
        }
      );
      expect(code, JSON.stringify(await new FileRunStore(root).listRuns())).toBe(0);
      expect(metadata.template).toBe(
        `open-qa-stage-${agentAt === "host" ? "l" : "m"}:${"a".repeat(20)}`
      );
      expect(kill).toHaveBeenCalledOnce();
      expect(scripted.starts).toHaveLength(2);
      expect(hostRuntime.start).toHaveBeenCalledTimes(agentAt === "host" ? 2 : 0);
      expect(agentConfigs).toHaveLength(agentAt === "stage" ? 2 : 0);
      for (const config of agentConfigs) {
        expect(config.mcp.url).toBe("http://127.0.0.1:4101/mcp");
        expect(config.access).toEqual({
          mode: "env",
          env: { ANTHROPIC_API_KEY: "selected-model-sentinel" },
        });
        expect(JSON.stringify(config)).not.toContain("host-subscription-sentinel");
        expect(JSON.stringify(config)).not.toContain("host-resolved-sentinel");
        expect(JSON.stringify(config)).not.toContain("unrelated-inventory-sentinel");
      }
      expect(new Set(scripted.starts.map((start) => start.mcp.token)).size).toBe(2);
      for (const secret of [
        "fake-qa-key",
        "host-subscription-sentinel",
        "host-resolved-sentinel",
        "unrelated-inventory-sentinel",
        "selected-model-sentinel",
      ])
        expect(launchConfig).not.toContain(secret);
      expect(remoteValues.length).toBeGreaterThanOrEqual(3);
      for (const values of remoteValues) {
        expect(values).toContain("selected-stage-sentinel");
        expect(values).not.toContain("host-subscription-sentinel");
        expect(values).not.toContain("host-resolved-sentinel");
        expect(values).not.toContain("unrelated-inventory-sentinel");
      }
      expect(client.create).toHaveBeenCalledWith(
        metadata.template,
        expect.objectContaining({ timeoutMs: 120000 })
      );
      const [run] = await new FileRunStore(root).listRuns();
      const snapshot = readExecutionSnapshot(run.run.metadata?.executionSnapshot);
      expect(snapshot).toMatchObject({
        status: "recorded",
        snapshot: { declared: { placement: "e2b" }, observed: { placement: "e2b" } },
      });
      expect(run.result).toMatchObject({ verdict: "passed" });
      expect(await readFile(join(root, "runs", run.run.id, "report.html"), "utf8")).toContain(
        "e2b"
      );
      const lines: string[] = [];
      expect(
        await sandboxesPruneCommand({ root }, { client, output: (line) => lines.push(line) })
      ).toBe(0);
      expect(client.kill).toHaveBeenCalledExactlyOnceWith("qa-sandbox");
      expect(lines[0]).toContain("killed=1 skipped=1 failed=0");
    } finally {
      await close();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
  15000
);
