import { describe, expect, it } from "vitest";
import type {
  AgentEvent,
  AgentSession,
  ArtifactStore,
  BatchSummary,
  CredentialResolver,
  IdGen,
  LeasePool,
  Lease,
} from "../ports";
import { DEFAULT_MODEL_ACCESS } from "../protocol";
import {
  agentRuntimeContract,
  agentSessionContract,
  artifactStoreContract,
  clockContract,
  credentialResolverContract,
  executorContract,
  idGenContract,
  judgeContract,
  leasePoolContract,
  notifierContract,
  runStoreContract,
  stageClientContract,
  stageHandleContract,
  FakeClock,
  FakeExecutor,
  FakeStage,
  MemoryRunStore,
  ScriptedRuntime,
} from "./index";

const provision = {
  runId: "contract-run",
  placement: "local-host" as const,
  actors: ["alice", "bob"],
};
const start = {
  actor: "alice",
  mcp: { url: "http://fake/mcp", token: "test-only" },
  system: "contract",
};
const script: readonly AgentEvent[][] = [
  [
    { kind: "usage", inputTokens: 1, outputTokens: 1 },
    { kind: "turn_end", reason: "done" },
  ],
  [{ kind: "text", text: "busy" }],
  [],
];

describe("reusable port contracts", () => {
  it("Executor", async () => {
    await executorContract(new FakeExecutor(), provision);
  });
  it("Executor lifecycle checks", async () => {
    const executor = new FakeExecutor();
    await executorContract(executor, provision, {
      health: async () => ({ status: "ready", t: 0 }),
      unauthorized: async () => true,
      disposed: async () => executor.handles.every((handle) => handle.disposed),
      unsupportedSpec: { ...provision, views: [{ surface: "desktop" }] },
    });
  });
  it.each(["health", "unauthorized", "disposed"] as const)(
    "detects broken Executor %s and still disposes",
    async (name) => {
      const executor = new FakeExecutor();
      const checks = {
        health: async () => ({ status: "starting" as const, t: 0 }),
        unauthorized: async () => false,
        disposed: async () => false,
      };
      await expect(executorContract(executor, provision, { [name]: checks[name] })).rejects.toThrow(
        "Port contract:"
      );
      expect(executor.handles.every((handle) => handle.disposed)).toBe(true);
    }
  );
  it("disposes a stage that incorrectly accepts unsupported requirements", async () => {
    const executor = new FakeExecutor();
    await expect(
      executorContract(executor, provision, { unsupportedSpec: provision })
    ).rejects.toThrow("expected rejection");
    expect(executor.handles.every((handle) => handle.disposed)).toBe(true);
  });
  it("StageHandle", async () => {
    await stageHandleContract(await new FakeExecutor().provision(provision));
  });
  it("AgentRuntime", async () => {
    await agentRuntimeContract(new ScriptedRuntime(script), start, "test");
  });
  it("AgentSession", async () => {
    await agentSessionContract(await new ScriptedRuntime(script).start(start), "test");
  });
  it("CredentialResolver", async () => {
    const resolver: CredentialResolver = {
      resolve: async (request) => request.access ?? DEFAULT_MODEL_ACCESS,
    };
    await credentialResolverContract(resolver, "claude-code");
  });
  it("StageClient", async () => {
    await stageClientContract(new FakeStage(new FakeClock(), [{ passed: true, evidence: {} }]), {
      view: { actor: "alice", view: "alice.web", type: "page", url: "https://example.com" },
      expect: {
        actor: "alice",
        view: "alice.web",
        condition: { type: "web.visible", text: "ready" },
      },
      passed: true,
      flush: { destination: { type: "directory", path: "contract-run" } },
    });
  });
  it("RunStore", async () => {
    const store = new MemoryRunStore();
    // Storage adapters may return object keys in a different order.
    await runStoreContract(store, async (id) =>
      (store.getRun(id)?.events ?? []).map(
        (event) => Object.fromEntries(Object.entries(event).reverse()) as typeof event
      )
    );
  });
  it("ArtifactStore", async () => {
    const files = new Map<string, Uint8Array>();
    const store: ArtifactStore = {
      put: async (run, artifact, data) => {
        files.set(`${run}/${artifact.path}`, data.slice());
      },
      signedUrl: async (run, path) => `memory://${run}/${path}`,
    };
    await artifactStoreContract(store, async (url) => files.get(url.slice("memory://".length))!);
  });
  it("rejects stores that accept decreasing event times", async () => {
    const store = new MemoryRunStore();
    const append = store.appendEvents.bind(store);
    store.appendEvents = async (id, events) => {
      let t = store.getRun(id)?.events.at(-1)?.t ?? 0;
      await append(
        id,
        events.map((event) => ({ ...event, t: (t = Math.max(t, event.t)) }))
      );
    };
    await expect(
      runStoreContract(store, async (id) => store.getRun(id)?.events ?? [])
    ).rejects.toThrow("expected rejection");
  });
  it("releases both leases when a conflicting acquire unexpectedly succeeds", async () => {
    const released: Lease[] = [];
    let seq = 0;
    await expect(
      leasePoolContract(
        {
          acquire: async (spec) => ({
            ...spec,
            id: `lease-${++seq}`,
            resources: { account: "test-account" },
          }),
          release: async (lease) => {
            released.push(lease);
          },
        },
        { runId: "contract-run", actor: "alice", resources: ["account"] }
      )
    ).rejects.toThrow("expected rejection");
    expect(released.map((lease) => lease.id).sort()).toEqual(["lease-1", "lease-2"]);
  });
  it("LeasePool", async () => {
    let held = false;
    const pool: LeasePool = {
      acquire: async (spec) => {
        if (held) throw new Error("Resource already held");
        held = true;
        return {
          id: "lease-1",
          runId: spec.runId,
          actor: spec.actor,
          resources: { account: "test-account" },
        };
      },
      release: async () => {
        held = false;
      },
    };
    await leasePoolContract(pool, {
      runId: "contract-run",
      actor: "alice",
      resources: ["account"],
    });
    expect(held).toBe(false);
  });
  it("Judge", async () => {
    await judgeContract({
      evaluate: async () => ({ verdict: "inconclusive", reason: "No evidence", evidence: {} }),
    });
    await judgeContract({
      evaluate: async () => ({ verdict: "passed", reason: "", evidence: {} }),
    });
  });
  it("Notifier", async () => {
    const sent: BatchSummary[] = [];
    await notifierContract(
      {
        notify: async (summary) => {
          sent.push(summary);
        },
      },
      async () => sent
    );
  });
  it("Clock", () => {
    clockContract(new FakeClock());
  });
  it("IdGen", () => {
    let seq = 0;
    idGenContract({ next: (prefix) => `${prefix}_${++seq}` });
  });
  it("detects a broken adapter rather than returning fake success", async () => {
    const ids: IdGen = { next: (prefix) => prefix };
    expect(() => idGenContract(ids)).toThrow("unique");
    await expect(
      judgeContract({
        evaluate: async () => ({ verdict: "invalid" as "passed", reason: "", evidence: {} }),
      })
    ).rejects.toThrow("valid verdict");
    await expect(
      artifactStoreContract(
        { put: async () => {}, signedUrl: async () => "memory://missing" },
        async () => new Uint8Array()
      )
    ).rejects.toThrow("round trip");
  });
  it("rejects agent sessions that ignore a mid-turn abort or outlive close", async () => {
    const finished: AgentEvent[] = [
      { kind: "text", text: "busy" },
      { kind: "usage", inputTokens: 1, outputTokens: 1 },
      { kind: "turn_end", reason: "done" },
    ];
    let closed = false;
    const deaf: AgentSession = {
      async *turn(_instruction, signal) {
        if (closed) throw new Error("closed");
        if (signal?.aborted) {
          yield* finished.slice(1, 2);
          yield { kind: "turn_end", reason: "error" };
          return;
        }
        yield* finished;
      },
      close: async () => {
        closed = true;
      },
    };
    await expect(agentSessionContract(deaf, "test")).rejects.toThrow("mid-flight");
    await expect(
      agentSessionContract(await new ScriptedRuntime(script).start(start), "test", {
        running: () => true,
      })
    ).rejects.toThrow("close must stop");
  });
  it("fails, and still closes, an agent session whose aborted turn never ends", async () => {
    let closed = false;
    const hanging: AgentSession = {
      async *turn(_instruction, signal) {
        if (!signal) {
          yield { kind: "usage", inputTokens: 1, outputTokens: 1 };
          yield { kind: "turn_end", reason: "done" };
          return;
        }
        yield { kind: "text", text: "busy" };
        await new Promise(() => {});
      },
      close: async () => {
        closed = true;
      },
    };
    await expect(agentSessionContract(hanging, "test", { cancelWithinMs: 20 })).rejects.toThrow(
      "cancellation limit"
    );
    expect(closed).toBe(true);
  });
});
