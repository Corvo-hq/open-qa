import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptance, canRetire, type FlowLifecycleStore, type FlowStatus } from "@corvo/qa-engine";
import { FileRunStore } from "./adapters/file-run-store";
import { lifecycleCommand } from "./lifecycle-command";

class MemoryLifecycle implements FlowLifecycleStore {
  rows = new Map<string, FlowStatus>();
  seed(flow: string, patch: Partial<FlowStatus>) {
    this.rows.set(flow, {
      flow,
      status: "draft",
      flakyStreak: 0,
      owner: null,
      latestRepeat: null,
      firstRun: null,
      acceptedAt: null,
      acceptedBy: null,
      retiredAt: null,
      ...patch,
    });
  }
  async get(flow: string) {
    return this.rows.get(flow);
  }
  async states(flows: readonly string[]) {
    return new Map(
      flows.flatMap((flow) => (this.rows.has(flow) ? [[flow, this.rows.get(flow)!]] : []))
    );
  }
  async accept(flow: string, input: { revision: string; by: string }) {
    const row = this.rows.get(flow);
    const decision = acceptance(row, input.revision);
    if (!decision.ok) return decision;
    Object.assign(row!, { status: "active", acceptedBy: input.by, acceptedAt: 1 });
    return { ok: true as const, status: row! };
  }
  async retire(flow: string) {
    const row = this.rows.get(flow);
    if (!row || !canRetire(row.status))
      return { ok: false as const, reason: row?.status ?? "draft" };
    Object.assign(row, { status: "retired", retiredAt: 1 });
    return { ok: true as const, status: row };
  }
  async baseline(flows: readonly string[], by: string) {
    const adopted = flows.filter((flow) => (this.rows.get(flow)?.status ?? "draft") === "draft");
    for (const flow of adopted) this.seed(flow, { status: "active", acceptedBy: by });
    return adopted;
  }
}

const flowYaml = (key: string) =>
  JSON.stringify({
    key,
    tier: "T1",
    name: key,
    story: "Read the page",
    actors: { visitor: { views: ["web"] } },
    views: { web: { surface: "web" } },
    steps: [{ do: "Read", expect: [{ "web.visible": { text: "Hello" } }] }],
  });

let root: string;
let store: MemoryLifecycle;
let lines: string[];
const sha = async (file: string) =>
  createHash("sha256")
    .update(await readFile(join(root, file)))
    .digest("hex");
const run = (
  action: "accept" | "retire",
  flow: string | undefined,
  options: Parameters<typeof lifecycleCommand>[2] = {},
  answer = true
) =>
  lifecycleCommand(
    action,
    flow,
    { root, by: "reviewer", ...options },
    {
      store,
      output: (line) => lines.push(line),
      interactive: true,
      confirm: vi.fn(async () => answer),
    }
  );

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "qa-lifecycle-"));
  await writeFile(join(root, "config.yaml"), JSON.stringify({ projectId: "project" }));
  await mkdir(join(root, "suites/smoke/drafts"), { recursive: true });
  await writeFile(join(root, "suites/smoke/home.flow.yaml"), flowYaml("home"));
  await writeFile(join(root, "suites/smoke/checkout.flow.yaml"), flowYaml("checkout"));
  await writeFile(join(root, "suites/smoke/drafts/issue-1.flow.yaml"), flowYaml("issue-1"));
  store = new MemoryLifecycle();
  lines = [];
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("pnpm qa accept", () => {
  it("prints the first-run replay, asks for confirmation and activates the flow", async () => {
    const revision = await sha("suites/smoke/home.flow.yaml");
    await mkdir(join(root, "runs/run-1"), { recursive: true });
    await writeFile(join(root, "runs/run-1/report.html"), "<html></html>");
    store.seed("home", { status: "review", firstRun: { runId: "run-1", revision, at: 0 } });
    expect(await run("accept", "home")).toBe(0);
    expect(lines[0]).toBe("home · review · first run run-1 · 1970-01-01T00:00:00.000Z");
    expect(lines[1]).toBe(
      `Replay: ${join(root, "runs/run-1/report.html")} (or pnpm qa open run-1)`
    );
    expect(lines).toContain(
      "home · active · accepted by reviewer; suite runs include it from now on"
    );
    expect(lines.join("\n")).not.toContain("drafts/");
    expect(store.rows.get("home")).toMatchObject({ status: "active", acceptedBy: "reviewer" });
  });
  it("tells the reviewer to move an accepted file out of drafts/", async () => {
    const revision = await sha("suites/smoke/drafts/issue-1.flow.yaml");
    store.seed("issue-1", { status: "review", firstRun: { runId: "run-2", revision, at: 0 } });
    expect(await run("accept", "issue-1")).toBe(0);
    expect(lines[1]).toContain("run run-2 is not in");
    expect(lines.at(-1)).toContain("Its file is under drafts/");
  });
  it("keeps the flow in review when the reviewer declines and shows the first run's verdict", async () => {
    const revision = await sha("suites/smoke/home.flow.yaml");
    const runs = new FileRunStore(root);
    await runs.createRun({ id: "run-1", flow: "home", startedAt: 0 });
    await runs.finishRun("run-1", { verdict: "failed", finishedAt: 1 });
    store.seed("home", { status: "review", firstRun: { runId: "run-1", revision, at: 0 } });
    expect(await run("accept", "home", {}, false)).toBe(1);
    expect(lines[1]).toContain("report not generated; pnpm qa open run-1");
    expect(lines[2]).toBe("First run verdict: failed");
    expect(lines.at(-1)).toBe("home · still in review");
    expect(store.rows.get("home")?.status).toBe("review");
  });
  it("refuses without a terminal even with --yes, because a person must watch the run", async () => {
    const revision = await sha("suites/smoke/home.flow.yaml");
    store.seed("home", { status: "review", firstRun: { runId: "run-1", revision, at: 0 } });
    await expect(
      lifecycleCommand(
        "accept",
        "home",
        { root, yes: true },
        { store, output: () => {}, interactive: false }
      )
    ).rejects.toThrow("Accepting a flow requires an interactive terminal");
  });
  it("explains why a draft, a changed flow or a retired flow cannot be accepted", async () => {
    expect(await run("accept", "home")).toBe(1);
    expect(lines.at(-1)).toContain("home · draft · no first run");
    store.seed("home", {
      status: "review",
      firstRun: { runId: "run-1", revision: "b".repeat(64), at: 0 },
    });
    expect(await run("accept", "home")).toBe(1);
    expect(lines.at(-1)).toContain("the flow file changed after its first run");
    store.seed("home", { status: "retired" });
    expect(await run("accept", "home")).toBe(1);
    expect(lines.at(-1)).toContain("home · retired");
  });
  it("rejects an unknown flow key and an ambiguous request", async () => {
    await expect(run("accept", "missing")).rejects.toThrow("Flow missing not found");
    await expect(run("accept", "home", { baseline: root })).rejects.toThrow(
      "accept requires either a flow key or --baseline"
    );
  });
  it("baselines existing flows outside drafts/ and keeps recorded states", async () => {
    store.seed("checkout", { status: "review" });
    store.seed("home", { status: "draft" });
    expect(await run("accept", undefined, { baseline: join(root, "suites"), yes: true })).toBe(0);
    expect(lines).toContain("  home");
    expect(lines.join("\n")).not.toContain("issue-1");
    expect(store.rows.get("home")).toMatchObject({
      status: "active",
      acceptedBy: "baseline:reviewer",
    });
    expect(store.rows.get("checkout")?.status).toBe("review");
    expect(store.rows.has("issue-1")).toBe(false);
    lines = [];
    expect(await run("accept", undefined, { baseline: join(root, "suites"), yes: true })).toBe(0);
    expect(lines[0]).toContain("nothing to adopt");
  });
});

describe("pnpm qa retire", () => {
  it("retires an active flow after confirmation", async () => {
    store.seed("home", { status: "active" });
    expect(await run("retire", "home")).toBe(0);
    expect(store.rows.get("home")?.status).toBe("retired");
    expect(await run("retire", "home")).toBe(0);
    expect(lines.at(-1)).toBe("home · already retired");
  });
  it("keeps the flow when declined and refuses drafts", async () => {
    store.seed("home", { status: "quarantined" });
    expect(await run("retire", "home", {}, false)).toBe(1);
    expect(store.rows.get("home")?.status).toBe("quarantined");
    expect(await run("retire", "checkout")).toBe(1);
    expect(lines.at(-1)).toContain("checkout · draft · only active or quarantined");
  });
  it("needs --yes without a terminal", async () => {
    store.seed("home", { status: "active" });
    await expect(
      lifecycleCommand("retire", "home", { root }, { store, output: () => {}, interactive: false })
    ).rejects.toThrow("pass --yes");
    expect(
      await lifecycleCommand(
        "retire",
        "home",
        { root, yes: true },
        { store, output: () => {}, interactive: false }
      )
    ).toBe(0);
  });
});
