import type {
  AgentRuntime,
  AgentSession,
  AgentStartOptions,
  ArtifactStore,
  Clock,
  CredentialResolver,
  Executor,
  IdGen,
  Judge,
  LeasePool,
  Notifier,
  ProvisionSpec,
  RunStore,
  StageClient,
  StageHandle,
} from "../ports";
import type { AgentEvent, BatchSummary, Lease, LeaseSpec } from "../ports";
import type {
  HealthResponse,
  ExpectRequest,
  FlushArtifactsRequest,
  ModelAccess,
  OpenViewRequest,
  RunEvent,
} from "../protocol";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(`Port contract: ${message}`);
}
function sameJson(first: unknown, second: unknown): boolean {
  const canonical = (value: unknown) =>
    JSON.stringify(value, (_, item: unknown) =>
      item !== null && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
        : item
    );
  return canonical(first) === canonical(second);
}
async function rejects(operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch {
    return;
  }
  throw new Error("Port contract: expected rejection");
}

export async function stageHandleContract(handle: StageHandle): Promise<void> {
  try {
    check(handle.endpoint.length > 0, "stage endpoint is required");
    check(handle.conductorToken.length > 0, "conductor token is required");
    const tokens = Object.values(handle.actorTokens);
    check(
      tokens.every((token) => token.length > 0 && token !== handle.conductorToken),
      "actor and conductor tokens must be distinct"
    );
    check(new Set(tokens).size === tokens.length, "actor tokens must be unique");
  } finally {
    await handle.asyncDispose();
    await handle.asyncDispose();
  }
}
export interface ExecutorContractChecks {
  health?: (handle: StageHandle) => Promise<HealthResponse>;
  unauthorized?: (handle: StageHandle) => Promise<boolean>;
  disposed?: (handle: StageHandle) => Promise<boolean>;
  unsupportedSpec?: ProvisionSpec;
}
export async function executorContract(
  executor: Executor,
  spec: ProvisionSpec,
  checks: ExecutorContractChecks = {}
): Promise<void> {
  const handle = await executor.provision(spec);
  try {
    check(handle.placement === spec.placement, "executor must preserve placement");
    if (checks.health)
      check((await checks.health(handle)).status === "ready", "provisioned stage must be ready");
    if (checks.unauthorized)
      check(await checks.unauthorized(handle), "requests without a token must be rejected");
    check(
      spec.actors.every((actor) => handle.actorTokens[actor]),
      "every actor must receive a token"
    );
  } finally {
    await stageHandleContract(handle);
    if (checks.disposed)
      check(
        await checks.disposed(handle),
        "dispose must remove the process and temporary directory"
      );
  }
  if (checks.unsupportedSpec) {
    let unsupported: StageHandle | undefined;
    try {
      await rejects(async () => {
        unsupported = await executor.provision(checks.unsupportedSpec!);
      });
    } finally {
      await unsupported?.asyncDispose();
    }
  }
}

export interface AgentContractChecks {
  // Keeps the agent busy; the contract aborts it after its first event or after abortAfterMs.
  cancelInstruction?: string;
  abortAfterMs?: number;
  cancelWithinMs?: number;
  // Reports whether anything the session started is still running; checked after close.
  running?: (session: AgentSession) => boolean | Promise<boolean>;
}

async function turnEvents(
  session: AgentSession,
  instruction: string,
  signal?: AbortSignal,
  onEvent?: (event: AgentEvent) => void
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.turn(instruction, signal)) {
    events.push(event);
    onEvent?.(event);
  }
  check(
    events.filter((event) => event.kind === "turn_end").length === 1,
    "exactly one turn_end is required"
  );
  check(events.at(-1)?.kind === "turn_end", "turn_end must be last");
  check(
    events.some((event) => event.kind === "usage"),
    "each turn must report usage"
  );
  return events;
}
function checkCanceled(events: AgentEvent[], message: string): void {
  const last = events.at(-1);
  check(last?.kind === "turn_end" && ["error", "budget"].includes(last.reason), message);
}
async function abortedTurn(
  session: AgentSession,
  instruction: string,
  checks: AgentContractChecks
): Promise<void> {
  const limitMs = checks.cancelWithinMs ?? 5000;
  const limitMessage = "aborted turn must end within the cancellation limit";
  const controller = new AbortController();
  let abortedAt: number | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  // Races the turn so an adapter that ignores abort fails the contract instead of hanging it.
  const expired = new Promise<never>((_, reject) =>
    controller.signal.addEventListener(
      "abort",
      () => {
        abortedAt = Date.now();
        deadline = setTimeout(() => reject(new Error(`Port contract: ${limitMessage}`)), limitMs);
      },
      { once: true }
    )
  );
  const timer = setTimeout(() => controller.abort(), checks.abortAfterMs ?? 50);
  try {
    const events = await Promise.race([
      turnEvents(session, instruction, controller.signal, () => controller.abort()),
      expired,
    ]);
    checkCanceled(events, "turn aborted mid-flight must terminate with error or budget");
    check(abortedAt !== undefined && Date.now() - abortedAt <= limitMs, limitMessage);
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
  }
}
export async function agentSessionContract(
  session: AgentSession,
  instruction: string,
  checks: AgentContractChecks = {}
): Promise<void> {
  try {
    await turnEvents(session, instruction);
    await abortedTurn(session, checks.cancelInstruction ?? instruction, checks);
    const controller = new AbortController();
    controller.abort();
    const events = await turnEvents(session, instruction, controller.signal);
    checkCanceled(events, "aborted turn must terminate with error or budget");
  } finally {
    await session.close();
  }
  if (checks.running) check(!(await checks.running(session)), "close must stop the session");
  await session.close();
  await rejects(() => turnEvents(session, instruction));
}
export async function agentRuntimeContract(
  runtime: AgentRuntime,
  options: AgentStartOptions,
  instruction: string,
  checks: AgentContractChecks = {}
): Promise<void> {
  check(runtime.id.length > 0, "runtime id is required");
  await agentSessionContract(await runtime.start(options), instruction, checks);
}
export async function credentialResolverContract(
  resolver: CredentialResolver,
  runtime: string
): Promise<void> {
  const inherited = await resolver.resolve({ runtime, actor: "contract" });
  check(inherited.mode === "inherit-login", "default model access must inherit CLI login");
  const access: ModelAccess = { mode: "env", env: { CONTRACT_TOKEN: "contract-only" } };
  const resolved = await resolver.resolve({ runtime, actor: "contract", access });
  check(
    resolved.mode === "env" && resolved.env.CONTRACT_TOKEN === access.env.CONTRACT_TOKEN,
    "explicit env access must be preserved"
  );
}

export interface StageContractFixture {
  view: OpenViewRequest;
  expect: ExpectRequest;
  passed: boolean;
  flush: FlushArtifactsRequest;
}
export async function stageClientContract(
  stage: StageClient,
  fixture: StageContractFixture
): Promise<void> {
  check((await stage.health()).status === "ready", "stage must be ready");
  const step = {
    actor: fixture.view.actor,
    step: fixture.expect.step ?? "contract-step",
    level: "pixel" as const,
  };
  check(
    sameJson(await stage.setStep(step), step),
    "setStep must preserve the trusted actor, step and level"
  );
  await rejects(() => stage.setStep(step, AbortSignal.abort()));
  const view = await stage.openView(fixture.view);
  try {
    check(
      view.actor === fixture.view.actor && view.view === fixture.view.view,
      "view identity must be preserved"
    );
    const { condition, ...expected } = await stage.expect(fixture.expect);
    check(expected.passed === fixture.passed, "configured expect outcome must be returned");
    check(!("storageState" in view), "openView must not return browser credentials");
    const recorded = await stage.recordStart({ views: [view.view] });
    check(
      recorded.format === "rrweb" &&
        recorded.recordings.some((item) => item.view === view.view && item.index.length > 0),
      "recordStart must return rrweb indexes"
    );
    const stopped = await stage.recordStop({ views: [view.view] });
    check(stopped.format === "rrweb", "recordStop must use rrweb");
    await stage.flushArtifacts(fixture.flush);
    const events: RunEvent[] = [];
    const controller = new AbortController();
    try {
      for await (const event of stage.events(0, controller.signal)) {
        check(event.seq > (events.at(-1)?.seq ?? 0), "stage seq must strictly increase");
        check(event.t >= (events.at(-1)?.t ?? 0), "stage time must not decrease");
        events.push(event);
        if (event.kind === "record_stopped" && event.view === view.view) break;
      }
    } finally {
      controller.abort();
    }
    check(
      events.some(
        (event) =>
          event.kind === "expect_result" &&
          sameJson(event.condition, condition ?? fixture.expect.condition) &&
          sameJson(event.result, expected)
      ),
      "expect response and event must agree after condition redaction"
    );
    const first = events[0];
    const last = events.at(-1);
    check(first && last && events.length >= 4, "stage must emit view, expect and recording events");
    const resumed: RunEvent[] = [];
    const resume = new AbortController();
    try {
      for await (const event of stage.events(first.seq, resume.signal)) {
        resumed.push(event);
        if (event.seq === last.seq) break;
      }
    } finally {
      resume.abort();
    }
    check(
      sameJson(resumed, events.slice(1)),
      "afterSeq must resume without missing or duplicate events"
    );
  } finally {
    await stage.closeView({ view: view.view });
  }
  const cleared = { actor: fixture.view.actor, level: "semantic" as const };
  check(
    sameJson(await stage.setStep(cleared), cleared),
    "setStep must support clearing the active step"
  );
}

export async function runStoreContract(
  store: RunStore,
  readEvents: (id: string) => Promise<readonly RunEvent[]>,
  runId = "contract-run"
): Promise<void> {
  const run = { id: runId, flow: "contract", startedAt: 0 };
  await store.createRun(run);
  await rejects(() => store.createRun(run));
  const first: RunEvent = { seq: 1, t: 1, by: "system", kind: "run_phase", phase: "queued" };
  await store.appendEvents(runId, [first]);
  await rejects(() =>
    store.appendEvents(runId, [
      { ...first, seq: 2 },
      { ...first, seq: 2 },
    ])
  );
  check(sameJson(await readEvents(runId), [first]), "invalid append must leave history unchanged");
  await rejects(() =>
    store.appendEvents(runId, [
      { ...first, seq: 2, t: 2 },
      { ...first, seq: 3, t: 0 },
    ])
  );
  check(sameJson(await readEvents(runId), [first]), "decreasing time must leave history unchanged");
  const action: RunEvent = {
    kind: "action",
    seq: 2,
    t: 1,
    by: "agent",
    actor: "alice",
    view: "web",
    tool: "web_click",
    args: { ref: "e1" },
    ok: true,
    ms: 0,
    changed: false,
    beforeShot: "shots/before.png",
    shot: "shots/after.png",
    target: {
      layer: "semantic",
      ref: "e1",
      role: "button",
      name: "Save",
      label: "Save changes",
      point: { x: 25, y: 30 },
      viewport: { width: 1568, height: 980 },
    },
  };
  await store.appendEvents(runId, [action]);
  check(sameJson(await readEvents(runId), [first, action]), "action screenshots must round trip");
  await store.finishRun(runId, { verdict: "passed", finishedAt: 1 });
  await rejects(() => store.appendEvents(runId, [{ ...first, seq: 3 }]));
  await rejects(() => store.appendEvents(`${runId}-missing`, [first]));
}
export async function artifactStoreContract(
  store: ArtifactStore,
  readUrl: (url: string) => Promise<Uint8Array>,
  runId = "contract-run"
): Promise<void> {
  const data = new Uint8Array([1, 2, 3]);
  await store.put(
    runId,
    { path: "contract.bin", contentType: "application/octet-stream", bytes: data.length },
    data
  );
  const url = await store.signedUrl(runId, "contract.bin", 60000);
  check(url.length > 0, "artifact URL must be nonempty");
  const restored = await readUrl(url);
  check(
    restored.length === data.length && restored.every((byte, index) => byte === data[index]),
    "artifact bytes must round trip"
  );
}
export async function leasePoolContract(pool: LeasePool, spec: LeaseSpec): Promise<void> {
  const lease = await pool.acquire(spec);
  try {
    check(
      lease.id.length > 0 && lease.runId === spec.runId && lease.actor === spec.actor,
      "lease must identify its owner"
    );
    check(
      spec.resources.every((resource) => resource in lease.resources),
      "lease must supply requested resources"
    );
    const controller = new AbortController();
    const conflicting = pool.acquire({ ...spec, runId: `${spec.runId}-other` }, controller.signal);
    controller.abort();
    let conflictingLease: Lease | undefined;
    try {
      await rejects(async () => {
        conflictingLease = await conflicting;
      });
    } finally {
      if (conflictingLease) await pool.release(conflictingLease);
    }
  } finally {
    await pool.release(lease);
  }
  const reacquired = await pool.acquire(spec);
  await pool.release(reacquired);
}
export async function typedLeasePoolContract(pool: LeasePool, spec: LeaseSpec): Promise<void> {
  const rejectAcquisition = async (acquisition: Promise<Lease>): Promise<void> => {
    let unexpected: Lease | undefined;
    try {
      await rejects(async () => {
        unexpected = await acquisition;
      });
    } finally {
      if (unexpected) await pool.release(unexpected);
    }
  };
  const first = await pool.acquire(spec);
  try {
    check(first.expiresAt !== undefined, "typed leases must expire");
    for (const request of spec.requests ?? [])
      check(
        first.allocations?.filter(
          (item) => item.actor === request.actor && item.kind === request.kind
        ).length === (request.count ?? 1),
        "typed leases must supply all requested kinds for each actor"
      );
    const controller = new AbortController();
    const blocked = pool.acquire({ ...spec, runId: `${spec.runId}-other` }, controller.signal);
    controller.abort();
    await rejectAcquisition(blocked);
  } finally {
    await pool.release(first);
  }
  const expired = await pool.acquire({ ...spec, ttlMs: 30 });
  let next: Lease | undefined;
  try {
    next = await pool.acquire({ ...spec, runId: `${spec.runId}-next`, timeoutMs: 2_000 });
    check(next.expiresAt! > expired.expiresAt!, "expired resources must become available");
    await pool.release(expired);
    await rejectAcquisition(pool.acquire({ ...spec, timeoutMs: 10 }));
  } finally {
    if (next) await pool.release(next);
    await pool.release(expired);
  }
}
export async function judgeContract(judge: Judge): Promise<void> {
  const result = await judge.evaluate("contract condition", {});
  check(
    ["passed", "failed", "inconclusive"].includes(result.verdict) &&
      typeof result.reason === "string",
    "judge must return a valid verdict and reason"
  );
}
export async function notifierContract(
  notifier: Notifier,
  readNotifications: () => Promise<readonly BatchSummary[]>
): Promise<void> {
  const summary: BatchSummary = {
    batchId: "contract-batch",
    runs: [{ runId: "contract-run", verdict: "passed" }],
  };
  await notifier.notify(summary);
  check(
    (await readNotifications()).some((item) => sameJson(item, summary)),
    "notifier must deliver the summary"
  );
}
export function clockContract(clock: Clock): void {
  const first = clock.now();
  const second = clock.now();
  check(
    Number.isFinite(first) && first >= 0 && second >= first,
    "clock must be finite and monotonic"
  );
}
export function idGenContract(ids: IdGen): void {
  const first = ids.next("contract");
  const second = ids.next("contract");
  check(
    first.startsWith("contract") && second.startsWith("contract") && first !== second,
    "ids must be unique and preserve prefix"
  );
}
