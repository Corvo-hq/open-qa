import { afterEach, describe, expect, it, vi } from "vitest";
import type { FlowLifecycle, FlowLifecycleStore, FlowStatus } from "@corvo/qa-engine";
import { NO_LIFECYCLE_NOTICE, selectByLifecycle } from "./flow-lifecycle";

const revision = "a".repeat(64);
const flow = (key: string, source = `suites/smoke/${key}.flow.yaml`, status?: "draft") => ({
  flow: { key, ...(status && { status }) } as never,
  definitions: { flow: { source, sha256: revision }, suite: null, config: null },
});
const state = (key: string, status: FlowLifecycle, firstRevision = revision): FlowStatus => ({
  flow: key,
  status,
  flakyStreak: 0,
  owner: null,
  latestRepeat: null,
  firstRun: status === "review" ? { runId: `${key}-run`, revision: firstRevision, at: 0 } : null,
  acceptedAt: null,
  acceptedBy: null,
  retiredAt: null,
});
const store = (...states: FlowStatus[]) =>
  ({
    states: async () => new Map(states.map((item) => [item.flow, item])),
  }) as unknown as FlowLifecycleStore;
const keys = (flows: { flow: { key: string } }[]) => flows.map(({ flow }) => flow.key);

afterEach(() => vi.unstubAllEnvs());

describe("lifecycle flow selection", () => {
  it("runs only active and quarantined flows on a suite trigger", async () => {
    const lines: string[] = [];
    const selected = await selectByLifecycle(
      ["active", "quarantined", "review", "retired", "unrecorded"].map((key) => flow(key)),
      "suite",
      store(
        state("active", "active"),
        state("quarantined", "quarantined"),
        state("review", "review"),
        state("retired", "retired")
      ),
      (line) => lines.push(line)
    );
    expect(keys(selected)).toEqual(["active", "quarantined"]);
    expect(lines).toEqual([
      "Skipped 3 flow(s) by lifecycle: 1 review, 1 retired, 1 draft. Run one flow file to give a draft its first run.",
    ]);
  });
  it("treats a renamed key as a new draft that the suite skips", async () => {
    const selected = await selectByLifecycle(
      [flow("checkout.v2"), flow("home")],
      "suite",
      store(state("checkout", "active"), state("home", "active")),
      () => {}
    );
    expect(keys(selected)).toEqual(["home"]);
  });
  it("skips a reviewed flow whose definition changed since its first run", async () => {
    const lines: string[] = [];
    const selected = await selectByLifecycle(
      [flow("home"), flow("other")],
      "suite",
      store(state("home", "review", "b".repeat(64)), state("other", "active")),
      (line) => lines.push(line)
    );
    expect(keys(selected)).toEqual(["other"]);
    expect(lines[0]).toContain("1 draft");
  });
  it("tells the operator to baseline when no flow in a suite has a record", async () => {
    await expect(
      selectByLifecycle(
        [flow("home"), flow("drafted", "suites/smoke/drafts/x.flow.yaml")],
        "suite",
        store(),
        () => {}
      )
    ).rejects.toThrow(
      "No active flows match the selection. 1 flow(s) outside drafts/ have no lifecycle record; adopt existing flows once with pnpm qa accept --baseline <directory>."
    );
  });
  it("lets a manual trigger run drafts and reviews, and explains the first run", async () => {
    const lines: string[] = [];
    const selected = await selectByLifecycle([flow("home")], "manual", store(), (line) =>
      lines.push(line)
    );
    expect(keys(selected)).toEqual(["home"]);
    expect(lines[0]).toContain("home · draft · this manual run becomes its first run");
    expect(lines[0]).toContain("pnpm qa accept home");
  });
  it("refuses to run a retired flow even manually", async () => {
    await expect(
      selectByLifecycle([flow("home")], "manual", store(state("home", "retired")), () => {})
    ).rejects.toThrow("Flow home is retired and no longer runs");
  });
  it("hides database errors behind a fixed message", async () => {
    const failing = {
      states: async () => {
        throw new Error("postgresql://user:secret@host/db");
      },
    } as unknown as FlowLifecycleStore;
    await expect(selectByLifecycle([flow("home")], "suite", failing, () => {})).rejects.toThrow(
      /^Cannot read flow lifecycle states; check QA_DATABASE_URL and applied migrations$/
    );
  });
  it("falls back to file rules and says so without a database", async () => {
    vi.stubEnv("QA_DATABASE_URL", "");
    const lines: string[] = [];
    const selected = await selectByLifecycle(
      [
        flow("home"),
        flow("generated", "suites/smoke/drafts/generated.flow.yaml"),
        flow("marked", "suites/smoke/marked.flow.yaml", "draft"),
      ],
      "suite",
      undefined,
      (line) => lines.push(line)
    );
    expect(keys(selected)).toEqual(["home"]);
    expect(lines).toEqual([NO_LIFECYCLE_NOTICE]);
    expect(
      keys(
        await selectByLifecycle(
          [flow("generated", "drafts/g.flow.yaml")],
          "manual",
          undefined,
          () => {}
        )
      )
    ).toEqual(["generated"]);
  });
});
