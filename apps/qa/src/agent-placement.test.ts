import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, parseFlow, type CredentialResolver } from "@corvo/qa-engine";
import type { ReviewEvidence } from "@corvo/qa-engine/protocol";
import { FakeExecutor, FakeStage, MemoryRunStore, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { expect, it, vi } from "vitest";
import { runCommand } from "./run-command";
import { createEngine } from "./engine";
import { remoteRunCommand } from "./remote-command";

it("rejects stage login before reading any project inventory or cloud config", async () => {
  await expect(
    runCommand("/missing-inventory-sentinel", {
      executor: "e2b",
      agentAt: "stage",
      modelAccess: "login",
    })
  ).rejects.toThrow("--agent-at stage cannot use --model-access login");
  await expect(
    runCommand("/missing-inventory-sentinel", { agentAt: "stage", modelAccess: "env" })
  ).rejects.toThrow("requires --executor e2b");
});
it("rejects server host/login requests before submission", async () => {
  const call = vi.fn();
  const client = { call };
  await expect(
    remoteRunCommand("flow", { agentAt: "host" }, { client: client as never })
  ).rejects.toThrow("must run at stage");
  await expect(
    remoteRunCommand(
      "flow",
      { agentAt: "stage", modelAccess: "login" },
      { client: client as never }
    )
  ).rejects.toThrow("personal or team");
  expect(call).not.toHaveBeenCalled();
});
it("enforces server stage placement at engine assembly", () => {
  const root = "/unused-project-sentinel";
  const base = { root, target: { url: "https://example.test" }, brief: { qaMd: "", personas: {} } };
  expect(() =>
    createEngine({ ...base, origin: "server", placement: "e2b", agentAt: "host" })
  ).toThrow("QA server");
  expect(() =>
    createEngine({ ...base, origin: "server", placement: "e2b", modelAccess: "login" })
  ).toThrow("cannot use");
  expect(() => createEngine({ ...base, origin: "server", placement: "local-host" })).toThrow(
    "QA server"
  );
});

it.each(["team", "inherit-login"] as const)(
  "runs server-origin engine with trusted stage credentials and %s assessments",
  async (assessmentAccess) => {
    const root = await mkdtemp(join(tmpdir(), "qa-server-placement-"));
    const executor = new FakeExecutor();
    const store = new MemoryRunStore();
    const host = {
      id: "claude-code",
      start: vi.fn(async () => {
        throw new Error("Host must not start");
      }),
    };
    const stageRuntime = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
    const stage = Object.assign(new FakeStage(), {
      captureEvidence: async () => ({
        views: [{ view: "visitor.web", text: "Hello", truncated: false, unavailable: false }],
      }),
    });
    const resolveCredential = vi.fn(
      async (
        request: Parameters<CredentialResolver["resolve"]>[0]
      ): ReturnType<CredentialResolver["resolve"]> => {
        if (!request.purpose)
          return { mode: "env" as const, env: { ANTHROPIC_API_KEY: "trusted-stage-key" } };
        return assessmentAccess === "team"
          ? {
              mode: "env" as const,
              env: {
                OPENAI_BASE_URL: "https://team-model.example.test/v1",
                OPENAI_API_KEY: "trusted-team-key",
              },
            }
          : { mode: "inherit-login" as const };
      }
    );
    const requestTeam = vi.fn(async (_url: unknown, options: RequestInit | undefined) => {
      expect(options?.headers).toMatchObject({ authorization: "Bearer trusted-team-key" });
      const body = JSON.parse(String(options?.body));
      const input = JSON.parse(body.messages[1].content);
      const purpose = body.response_format.json_schema.name;
      const result =
        purpose === "judge"
          ? { nonce: input.nonce, pass: true, confidence: 0.99, reason: "Observed Hello" }
          : {
              nonce: input.nonce,
              confidence: 0.99,
              reason: "Observed expected result",
              findings: [],
              checks: (input.evidence as ReviewEvidence).steps.flatMap(({ evidence }) =>
                ["do", "evidence", "wait", "scope", "other"].map((item) => ({
                  actor: evidence.actor,
                  step: evidence.step,
                  item,
                  status: "pass",
                  reason: "Observed Hello",
                  eventSeqs: [],
                  shots: [],
                }))
              ),
            };
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }],
      });
    });
    vi.stubGlobal("fetch", requestTeam);
    const registry = new Map<string, unknown>();
    const onCleanup = vi.fn();
    try {
      const engine = createEngine({
        root,
        runId: "server_run",
        onCleanup,
        origin: "server",
        placement: "e2b",
        executor,
        runtime: host,
        stageRuntime: (handle, runtime) => {
          expect(handle).toBe(executor.handles[0]);
          expect(runtime).toBe(host);
          return { id: "claude-code", start: stageRuntime.start.bind(stageRuntime) };
        },
        credentials: { resolve: resolveCredential },
        runStore: store,
        onStage: async (run, handle) => {
          registry.set(`project/${run}`, handle);
        },
        connectStage: () => stage,
        target: { url: "https://example.test" },
        brief: { qaMd: "", personas: {} },
        judgeConfig: { model: "team-judge", screenshots: false },
        reviewerConfig: { model: "team-reviewer", screenshots: false },
        retries: 0,
        replay: "off",
      });
      const result = await engine.run(
        compile(
          parseFlow({
            key: "server.smoke",
            tier: "T2",
            name: "Server smoke",
            story: "Read the heading",
            record: [],
            actors: { visitor: { views: ["web"] } },
            views: { web: { surface: "web" } },
            steps: [{ id: "read", do: "Read heading", judge: "Heading says Hello" }],
          })
        )
      );
      expect(result.verdict).toBe(assessmentAccess === "team" ? "passed" : "inconclusive");
      expect(host.start).not.toHaveBeenCalled();
      expect(stageRuntime.starts).toHaveLength(1);
      expect(stageRuntime.starts[0]!.access).toEqual({
        mode: "env",
        env: { ANTHROPIC_API_KEY: "trusted-stage-key" },
      });
      expect(
        resolveCredential.mock.calls.map(([request]) => request.purpose).filter(Boolean)
      ).toEqual(["judge", "reviewer"]);
      expect(requestTeam).toHaveBeenCalledTimes(assessmentAccess === "team" ? 2 : 0);
      expect(executor.handles[0]!.disposed).toBe(true);
      expect(registry.size).toBe(1);
      expect(registry.has("project/server_run")).toBe(true);
      expect(onCleanup).toHaveBeenCalledExactlyOnceWith("server_run", true);
    } finally {
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  }
);
