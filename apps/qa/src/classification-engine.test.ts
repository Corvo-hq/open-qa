import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { rename, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  "budget-retry",
  "product-result",
  "all-pass",
  "cli-history",
  "separate-history",
  "write-only",
  "wrong-origin",
  "no-scope",
  "revision-mismatch",
])(
  "uses scoped run history and attributes classification to the original attempt for local and remote runs (%s)",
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
      // Every classifier Git command needs both variables, including rev-parse,
      // status and the scoped ls-tree/diff reader. PATH alone cannot find this repo.
      if (mode === "product-result") {
        await rename(join(root, ".git"), join(root, "cache-git"));
        vi.stubEnv("GIT_DIR", join(root, "cache-git"));
        vi.stubEnv("GIT_WORK_TREE", root);
        await writeFile(join(root, "cache-git/info/exclude"), "cache-git/\n");
      }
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
      const makeStage = () =>
        Object.assign(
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
      let stage = makeStage();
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
      if (mode === "budget-retry")
        return await verifyClassifierBudget(engineOptions, plan, () => (stage = makeStage()));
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
          ? { category: null, source: "fallback", needsReview: true }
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
          ? []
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
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  }
);

async function verifyClassifierBudget(
  engineOptions: EngineOptions,
  plan: ReturnType<typeof compile>,
  connectStage: EngineOptions["connectStage"]
) {
  const key = "synthetic-classifier-budget-key";
  let forwards = 0;
  let queries = 0;
  const server = createServer((req, res) => {
    expect(req.headers.authorization).toBe("Bearer " + key);
    if (req.url === "/v1/model/info") {
      if (++queries > 1) {
        res.writeHead(503).end();
        return;
      }
      res.end(
        JSON.stringify({
          data: [
            {
              model_name: "gpt-5.4",
              model_info: {
                input_cost_per_token: 0.000004,
                output_cost_per_token: 0.001,
                cache_read_input_token_cost: 0,
                cache_creation_input_token_cost: 0,
              },
            },
          ],
        })
      );
      return;
    }
    forwards++;
    res.end(
      JSON.stringify({
        usage: { input_tokens: forwards === 1 ? 2000 : 250, output_tokens: forwards === 1 ? 2 : 0 },
      })
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const budget = vi.fn();
  const calls: { actor: string; token: string; status: number }[] = [];
  const actor = engineOptions.runtime!;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const persist = vi.fn(async () => {
    throw new Error("synthetic write failure");
  });
  Object.assign(engineOptions.runStore!, { recordBudget: persist });
  try {
    const result = await createEngine({
      ...engineOptions,
      connectStage,
      placement: "local-host",
      modelAccess: "env",
      credentials: undefined,
      classifier: undefined,
      model: "gpt-5.4",
      modelCredentials: { mode: "env", env: { OPENAI_API_KEY: key, OPENAI_BASE_URL: base } },
      budgetPrices: JSON.stringify([
        {
          provider: "openai",
          model: "gpt-5.4",
          max_input_tokens: 100000,
          max_output_tokens: 8,
          pricing: "gateway",
        },
      ]),
      retries: 1,
      onBudget: budget,
      runtime: {
        id: "codex",
        async start(start, signal) {
          if (start.access?.mode !== "env") throw new Error("Missing model access");
          const env = start.access.env;
          const response = await fetch(env.OPENAI_BASE_URL + "/responses", {
            method: "POST",
            headers: { authorization: "Bearer " + env.OPENAI_API_KEY },
            body: JSON.stringify({ model: "gpt-5.4", input: [] }),
            signal,
          });
          calls.push({ actor: start.actor, token: env.OPENAI_API_KEY, status: response.status });
          if (!response.ok || start.actor === "classifier")
            throw new Error("Synthetic classification unavailable");
          return actor.start(start, signal);
        },
      },
    }).run({ ...plan, budget: { usd: 0.01, enforcement: "hard" } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Configure max_image_tokens"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Could not persist"));
    expect(persist).toHaveBeenCalledTimes(2);
    expect(queries).toBe(1);
    expect(result.runs.map((run) => run.errorReason)).toEqual(["budget", undefined]);
    expect(result.runs.map((run) => run.verdict)).toEqual(["failed", "failed"]);
    expect(calls.map(({ actor, status }) => [actor, status])).toEqual([
      ["visitor", 200],
      ["visitor", 200],
      ["classifier", 402],
      ["classifier", 200],
    ]);
    expect(calls[0].token).not.toBe(calls[1].token);
    expect(calls[2].token).toBe(calls[0].token);
    expect(calls[3].token).toBe(calls[1].token);
    expect(budget.mock.calls).toEqual([
      [
        result.runs[0].runId,
        { limitUsd: 0.01, spentUsd: 0.01, reservedUsd: 0, blockedRequests: 1 },
      ],
      [
        result.runs[1].runId,
        { limitUsd: 0.01, spentUsd: 0.002, reservedUsd: 0, blockedRequests: 0 },
      ],
    ]);
  } finally {
    warn.mockRestore();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
