import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import {
  compile,
  parseFlow,
  qaConfigSchema,
  ModelReviewer,
  type ClassificationStore,
  type RunStore,
} from "@corvo/qa-engine";
import type { Classification, ReviewEvidence } from "@corvo/qa-engine/protocol";
import { FakeExecutor, FakeStage, MemoryRunStore, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { createEngine, type EngineOptions } from "./engine";
import { runCommand } from "./run-command";
import { captureExecutionSnapshot } from "./execution-snapshot";
import { ClassificationNotifier } from "./classification-notifier";

it.each([
  "product-result",
  "all-pass",
  "cli-history",
  "separate-history",
  "write-only",
  "wrong-origin",
  "no-scope",
  "revision-mismatch",
])(
  "uses remote-only history with fake E2B and preserves classification safeguards (%s)",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "qa-remote-classification-"));
    try {
      const git = async (...args: string[]) =>
        (await promisify(execFile)("git", args, { cwd: root })).stdout.trim();
      const commit = async () => {
        await git("add", ".");
        await git(
          "-c",
          "user.name=QA Test",
          "-c",
          "user.email=qa@example.test",
          "commit",
          "--quiet",
          "-m",
          "Fixture"
        );
      };
      await git("init", "--quiet");
      await writeFile(join(root, ".gitignore"), "cache/\nruns/\n");
      await writeFile(join(root, "product.ts"), 'export const heading = "Hello";\n');
      await commit();
      const baseline = await git("rev-parse", "HEAD");
      const flow = parseFlow({
        key: "smoke",
        tier: "T2",
        name: "Smoke",
        story: "Read product heading",
        record: [],
        actors: { visitor: { views: ["web"] } },
        views: { web: { surface: "web" } },
        steps: [
          {
            id: "open",
            do: "Click Load and wait for a completed response showing Hello",
            expect: [{ "web.visible": { text: "Hello" } }],
          },
        ],
      });
      const plan = compile(flow);
      if (mode === "cli-history") {
        await writeFile(join(root, "smoke.flow.yaml"), JSON.stringify(flow));
        await writeFile(
          join(root, "config.yaml"),
          JSON.stringify({
            projectId: "test",
            targets: { local: { url: "https://example.test", allow: ["example.test"] } },
            classifier: { sourceFiles: ["product.ts"] },
          })
        );
        await commit();
      }
      const snapshot = captureExecutionSnapshot({
        config: qaConfigSchema.parse({
          projectId: "test",
          targets: {
            local: {
              url: mode === "wrong-origin" ? "https://other.test" : "https://example.test",
              allow: ["example.test"],
              revision: baseline,
            },
          },
        }),
        definitions: {
          flow: { source: "smoke.flow.yaml", sha256: "a".repeat(64) },
          suite: null,
          config: null,
        },
        plan,
        targetName: "local",
        runtime: "claude-code",
        retries: 0,
        versions: { cli: "0.0.0", engine: "0.0.0", node: "22", commit: baseline, dirty: false },
        env: {},
      });
      const remote = new MemoryRunStore();
      await remote.createRun({
        id: "baseline",
        flow: "smoke",
        startedAt: 0,
        metadata: { executionSnapshot: snapshot },
      });
      await remote.finishRun("baseline", { verdict: "passed", finishedAt: 1 });
      await writeFile(
        join(root, "product.ts"),
        'export const heading = "Internal server error";\n'
      );
      await commit();
      const current = await git("rev-parse", "HEAD");
      const predictions = new Map<string, Classification>();
      const classifications: ClassificationStore = {
        saveClassification: async (id, prediction) => {
          predictions.set(id, prediction);
        },
        getClassification: async (id) => ({
          classification: predictions.get(id) ?? null,
          labels: [],
        }),
        labelClassification: async () => {
          throw new Error("No human labels in this fixture");
        },
      };
      const failedExpect = mode !== "product-result";
      const stage = Object.assign(
        new FakeStage(undefined, [
          {
            passed: !failedExpect,
            evidence: {},
            ...(failedExpect && { reason: "Expected Hello; observed Internal server error" }),
          },
        ]),
        {
          captureEvidence: async () => ({
            views: [
              {
                view: "visitor.web",
                text: "Internal server error",
                truncated: false,
                unavailable: false,
              },
            ],
          }),
        }
      );
      const complete = vi.fn(
        async ({ input }: import("@corvo/qa-engine").IndependentModelRequest) => {
          const { steps } = input.evidence as unknown as ReviewEvidence;
          expect(steps[0]!.evidence.views[0]!.text).toBe("Internal server error");
          const action = steps[0]!.evidence.events.find(
            (event) => event.kind === "action" && event.tool === "web_click"
          );
          expect(action).toBeDefined();
          return {
            source: "fake",
            text: JSON.stringify({
              nonce: input.nonce,
              confidence: 0.99,
              reason: "The actor performed and waited correctly; the product returned an error",
              findings: [],
              checks: steps.flatMap(({ evidence }) =>
                ["do", "evidence", "wait", "scope", "other"].map((item) => ({
                  actor: evidence.actor,
                  step: evidence.step,
                  item,
                  status: !failedExpect && item === "evidence" ? "fail" : "pass",
                  ...(!failedExpect && item === "evidence" && { failureCause: "product-result" }),
                  reason: "Stable error response after correct action",
                  eventSeqs: [action!.seq],
                  shots: [],
                }))
              ),
            }),
          };
        }
      );
      const classify = vi.fn(async ({ gitDiff }: { gitDiff: string; failure: string }) => {
        expect(gitDiff).toContain('-export const heading = "Hello"');
        expect(gitDiff).toContain('+export const heading = "Internal server error"');
        return {
          category: "product-bug" as const,
          confidence: 0.99,
          reason: "Changed heading breaks the product",
        };
      });
      const send = vi.fn(async () => {});
      const executor = new FakeExecutor();
      const appendCache = vi.fn(async () => {
        throw new Error("Failed attempts cannot promote cache entries");
      });
      const writeOnly: RunStore = {
        createRun: remote.createRun.bind(remote),
        appendEvents: remote.appendEvents.bind(remote),
        finishRun: remote.finishRun.bind(remote),
      };
      const engineOptions: EngineOptions = {
        root,
        placement: "e2b",
        executor,
        connectStage: () => stage,
        target: {
          url: "https://example.test",
          revision: mode === "revision-mismatch" ? baseline : current,
        },
        runStore: mode === "write-only" || mode === "separate-history" ? writeOnly : remote,
        ...(mode === "separate-history" && { runHistory: remote }),
        classifications,
        classifier: { classify },
        classifierConfig: {
          timeoutMs: 60000,
          screenshots: false,
          sourceFiles: mode === "no-scope" ? undefined : ["product.ts"],
        },
        reviewer: new ModelReviewer({ complete }),
        retries: 0,
        replay: "off",
        replayCache: {
          latest: async () => undefined,
          history: async () => [],
          append: appendCache,
        },
        runtime: new ScriptedRuntime(
          [
            [
              { kind: "tool_call", id: "click", tool: "web_click", args: {} },
              { kind: "turn_end", reason: "done" },
            ],
          ],
          async () => {
            stage.append({
              by: "agent",
              kind: "action",
              actor: "visitor",
              step: "open",
              tool: "web_click",
              args: {},
              ok: true,
              ms: 0,
              data: {},
            });
            return { ok: true, data: {}, ms: 0 };
          }
        ),
        credentials: { resolve: async () => ({ mode: "inherit-login" }) },
        brief: { qaMd: "Fixture", personas: {} },
        notifier: new ClassificationNotifier({ send }, "infra"),
        classificationOwners: { flowOwner: "flow-owner", areaOwner: "feature-owner" },
      };
      const result =
        mode === "cli-history"
          ? await (async () => {
              expect(
                await runCommand(
                  root,
                  { root, retries: 0 },
                  {
                    ...engineOptions,
                    output: () => {},
                  }
                )
              ).toBe(1);
              const [run] = await remote.listRuns(1);
              return { verdict: run!.result!.verdict, runs: [{ runId: run!.run.id }] };
            })()
          : await createEngine(engineOptions).run(plan);
      expect(result.verdict).toBe("failed");
      expect(complete).toHaveBeenCalledOnce();
      const prediction = predictions.get(result.runs[0]!.runId);
      const fallback = ["write-only", "wrong-origin", "no-scope", "revision-mismatch"].includes(
        mode
      );
      expect(prediction).toMatchObject(
        fallback
          ? { category: "test-case", source: "fallback" }
          : { category: "product-bug", source: "model" }
      );
      expect(classify).toHaveBeenCalledTimes(fallback ? 0 : 1);
      const reasons: Record<string, string> = {
        "write-only": "no classification history reader",
        "wrong-origin": "No passed baseline",
        "no-scope": "sourceFiles configured",
        "revision-mismatch": "does not match the declared target revision",
      };
      if (fallback) expect(prediction!.reason).toContain(reasons[mode]);
      expect(send.mock.calls).toMatchObject(
        fallback
          ? [
              [{ owner: "flow-owner", channel: "dashboard" }],
              [{ owner: "flow-owner", channel: "weekly-digest" }],
            ]
          : [
              [{ owner: "feature-owner", channel: "discord-qa" }],
              [{ owner: "feature-owner", channel: "pr-comment" }],
            ]
      );
      const stored = remote.getRun(result.runs[0]!.runId)!;
      if (mode === "product-result") {
        expect(stored.result?.reason).toContain("Reviewer failed (product result)");
        expect(stored.events.filter((event) => event.kind === "reviewer_result")).toMatchObject([
          { result: { status: "completed" } },
        ]);
        expect(
          stored.events.some(
            (event) => event.kind === "reviewer_result" && event.failureType === "agent"
          )
        ).toBe(false);
      }
      expect(appendCache).not.toHaveBeenCalled();
      expect(executor.provisions[0]!.placement).toBe(mode === "cli-history" ? "local-host" : "e2b");
      expect(executor.handles[0]!.disposed).toBe(true);
      await expect(readFile(join(root, "runs", "baseline", "run.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await git("status", "--porcelain")).toBe("");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
