import { describe, expect, it, vi } from "vitest";
import type { BatchSummary } from "@corvo/qa-engine";
import {
  resultNotifiers,
  type ResultContext,
  type ResultTransports,
  type QaComment,
} from "./result-notifier";

const sha = "a".repeat(40);
const base = { repository: "example/product", commit: sha, target: "staging" } as const;
const summary: BatchSummary = {
  batchId: "batch",
  runs: [
    { runId: "bad", verdict: "failed", reportUrl: "https://reports.example.org/bad/report.html" },
    { runId: "good", verdict: "passed" },
  ],
};
function fixture() {
  const comments: QaComment[] = [];
  const transports: ResultTransports = {
    github: {
      appId: 1045,
      status: vi.fn(async () => {}),
      comments: vi.fn(async () => ({ comments })),
      createComment: vi.fn(async ({ body }) => {
        comments.push({ id: comments.length + 1, body, appId: 1045 });
      }),
      updateComment: vi.fn(async ({ id, body }) => {
        comments.find((comment) => comment.id === id)!.body = body;
      }),
    },
    discord: { send: vi.fn(async () => {}) },
  };
  const make = (context: ResultContext) =>
    resultNotifiers("project", context, transports, {
      publicOrigins: ["https://reports.example.org"],
      details: {
        good: { flow: "public-site.home" },
        bad: { flow: "public-site.changelog", replayUrl: "https://reports.example.org/bad/replay" },
      },
    });
  return { comments, transports, make };
}
describe("batch result routing", () => {
  it.each([
    ["staging", "error"],
    ["pr-label", "error"],
    ["new-flow", "error"],
    ["staging", "failed"],
    ["pr-label", "failed"],
    ["new-flow", "failed"],
  ] as const)(
    "explains budget exhaustion in %s notifications with verdict %s",
    async (source, verdict) => {
      const { make, transports, comments } = fixture();
      const context: ResultContext =
        source === "staging" ? { ...base, source } : { ...base, source, pullRequest: 12 };
      for (const notifier of Object.values(make(context)))
        await notifier.notify({
          batchId: "batch",
          runs: [{ runId: "bad", verdict, errorReason: "budget" }],
        });
      const body =
        comments[0]?.body ?? vi.mocked(transports.discord.send).mock.calls[0]?.[0].content;
      expect(body).toContain(`${verdict} (budget exhausted)`);
      expect(body).not.toContain("Reviewer");
      if (source === "staging")
        expect(transports.github.status).toHaveBeenCalledWith(
          expect.objectContaining({
            state: verdict === "failed" ? "failure" : "error",
            description: expect.stringContaining("1 budget exhausted"),
          }),
          expect.any(AbortSignal)
        );
    }
  );
  it.each([
    [{ ...base, source: "staging" }, ["commit", "discord"]],
    [{ ...base, source: "pr-label", pullRequest: 12 }, ["pr"]],
    [{ ...base, source: "nightly" }, ["discord"]],
    [{ ...base, source: "new-flow", pullRequest: 12 }, ["pr"]],
    [{ ...base, source: "remote" }, []],
  ] as const)("routes %j", async (context, channels) => {
    const { make, transports, comments } = fixture();
    const notifiers = make(context);
    expect(Object.keys(notifiers)).toEqual(channels);
    for (const notifier of Object.values(notifiers)) await notifier.notify(summary);
    if (context.source === "staging") {
      expect(transports.github.status).toHaveBeenCalledWith(
        expect.objectContaining({
          context: "open-qa/smoke",
          state: "failure",
          sha,
          targetUrl: "https://reports.example.org/bad/report.html",
        }),
        expect.any(AbortSignal)
      );
    }
    const body = comments[0]?.body ?? vi.mocked(transports.discord.send).mock.calls[0]?.[0].content;
    if (body) {
      expect(body).toContain(
        context.source === "new-flow" ? "1 flow, 1 failed" : "2 flows, 1 failed"
      );
      expect(body).toContain("public-site.changelog");
      expect(body).toContain("https://reports.example.org/bad/report.html");
      expect(body).toContain("Replay: https://reports.example.org/bad/replay");
      if (context.source === "new-flow") expect(body).toContain("Please confirm");
      if (context.source === "nightly") expect(body).toContain("Nightly");
    }
  });

  it("finds the app-owned marker after restart and updates one comment on the second label", async () => {
    const { make, comments, transports } = fixture();
    const context = { ...base, source: "pr-label", pullRequest: 12 } as const;
    await make(context).pr!.notify(summary);
    await make(context).pr!.notify({
      batchId: "second",
      runs: [{ runId: "good", verdict: "passed" }],
    });
    expect(transports.github.createComment).toHaveBeenCalledTimes(1);
    expect(transports.github.updateComment).toHaveBeenCalledTimes(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("1 flow, 0 failed");
  });

  it.each([
    ["pr-label", null],
    ["pr-label", 999],
    ["pr-label", 1045],
    ["new-flow", null],
    ["new-flow", 999],
    ["new-flow", 1045],
  ] as const)("checks %s App attribution %s with a legitimate body", async (source, appId) => {
    const { make, comments, transports } = fixture();
    const context = { ...base, source, pullRequest: 12 } as const;
    await make(context).pr!.notify({ ...summary, runs: [summary.runs[0]!] });
    const originalBody = comments[0]!.body;
    expect(originalBody).toMatch(
      source === "new-flow"
        ? /^<!-- open-qa:result:[a-f0-9]{64}:new-flow:[a-f0-9]{64} -->\nNew flow/
        : /^<!-- open-qa:result:[a-f0-9]{64} -->\nSmoke/
    );
    comments[0] = { id: 99, appId, body: originalBody };
    vi.mocked(transports.github.createComment).mockClear();
    vi.mocked(transports.github.updateComment).mockClear();

    await make(context).pr!.notify({
      batchId: "second",
      runs: [{ runId: "bad", verdict: "passed" }],
    });

    if (appId === 1045) {
      expect(transports.github.createComment).not.toHaveBeenCalled();
      expect(transports.github.updateComment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: 99 }),
        expect.any(AbortSignal)
      );
      expect(comments).toHaveLength(1);
    } else {
      expect(transports.github.updateComment).not.toHaveBeenCalled();
      expect(transports.github.createComment).toHaveBeenCalledTimes(1);
      expect(comments[0]).toEqual({ id: 99, appId, body: originalBody });
      expect(comments).toHaveLength(2);
    }
    const owned = comments.filter((comment) => comment.appId === 1045);
    expect(owned).toHaveLength(1);
    expect(owned[0]!.body).toContain("1 flow, 0 failed");
  });

  it("refuses a new-flow batch with missing identity before any partial comment write", async () => {
    const { transports } = fixture();
    const notifier = resultNotifiers(
      "project",
      { ...base, source: "new-flow", pullRequest: 12 },
      transports,
      {
        details: { bad: { flow: "public-site.changelog" } },
      }
    );
    await expect(notifier.pr!.notify(summary)).rejects.toThrow("QA result delivery failed");
    expect(transports.github.createComment).not.toHaveBeenCalled();
    expect(transports.github.updateComment).not.toHaveBeenCalled();
  });

  it("paginates comments rather than assuming the marker is on page one", async () => {
    const { make, transports, comments } = fixture();
    const context = { ...base, source: "pr-label", pullRequest: 12 } as const;
    await make(context).pr!.notify(summary);
    vi.mocked(transports.github.comments)
      .mockResolvedValueOnce({ comments: [], nextPage: 2 })
      .mockResolvedValueOnce({ comments });
    await make(context).pr!.notify(summary);
    expect(transports.github.comments).toHaveBeenLastCalledWith(
      expect.objectContaining({ page: 2 }),
      expect.any(AbortSignal)
    );
    expect(transports.github.createComment).toHaveBeenCalledTimes(1);
  });

  it.each([
    "https://reports.example.org/a?X-Goog-Signature=secret",
    "https://token@reports.example.org/a",
    "http://reports.example.org/a",
    "https://private.internal/a",
    "file:///tmp/private",
    "https://reports.example.org/a#token",
    "https://reports.example.org/private/report.html",
    "https://reports.example.org/%74oken/abc",
    "https://reports.example.org/home/runner/report.html",
  ])("omits unsafe report and replay URLs: %s", async (url) => {
    const { transports } = fixture();
    const notifier = resultNotifiers("project", { ...base, source: "nightly" }, transports, {
      publicOrigins: ["https://reports.example.org", "https://private.internal"],
      details: { bad: { flow: "../../private", replayUrl: url } },
    });
    await notifier.discord!.notify({
      batchId: "batch",
      runs: [{ runId: "bad", verdict: "failed", reportUrl: url }],
    });
    const body = vi.mocked(transports.discord.send).mock.calls[0]![0].content;
    expect(body).not.toContain(url);
    expect(body).not.toContain("private");
  });

  it("bounds Discord content, disables mentions, and retains failure links before passing flows", async () => {
    const { make, transports } = fixture();
    await make({ ...base, source: "nightly" }).discord!.notify({
      batchId: "batch",
      runs: [
        ...Array.from({ length: 100 }, (_, i) => ({
          runId: `run-${i}`,
          verdict: "passed" as const,
        })),
        ...summary.runs,
      ],
    });
    const payload = vi.mocked(transports.discord.send).mock.calls[0]![0];
    expect(payload.content.length).toBeLessThanOrEqual(2000);
    expect(payload.content).toContain("bad/report.html");
    expect(payload.allowedMentions).toEqual({ parse: [] });
  });

  it.each([1, 2])("uses the correct noun for %s omitted flows", async (omitted) => {
    const { transports } = fixture();
    const runs = Array.from({ length: 80 }, (_, index) => ({
      runId: `run-${index}`,
      verdict: "passed" as const,
    }));
    const notifier = resultNotifiers("project", { ...base, source: "nightly" }, transports, {
      details: Object.fromEntries(runs.map((run) => [run.runId, { flow: "a".repeat(79) }])),
    });
    await notifier.discord!.notify({ batchId: "batch", runs });
    const firstBody = vi.mocked(transports.discord.send).mock.calls[0]![0].content;
    const visible = firstBody.split("\n- ").length - 1;
    await notifier.discord!.notify({ batchId: "batch", runs: runs.slice(0, visible + omitted) });
    expect(vi.mocked(transports.discord.send).mock.calls[1]![0].content).toContain(
      `${omitted} more flow${omitted === 1 ? "" : "s"} omitted.`
    );
  });

  it("replaces transport errors without retaining their secret-bearing cause", async () => {
    const { make, transports } = fixture();
    vi.mocked(transports.discord.send).mockRejectedValue(
      new Error("https://discord.com/api/webhooks/secret")
    );
    await expect(make({ ...base, source: "nightly" }).discord!.notify(summary)).rejects.toEqual(
      new Error("QA result delivery failed")
    );
  });

  it("attaches replay evidence for a passed new-flow run awaiting confirmation", async () => {
    const { make, comments } = fixture();
    await make({ ...base, source: "new-flow", pullRequest: 12 }).pr!.notify({
      batchId: "batch",
      runs: [{ ...summary.runs[0]!, verdict: "passed" }],
    });
    expect(comments[0]!.body).toContain("0 failed");
    expect(comments[0]!.body).toContain("Replay: https://reports.example.org/bad/replay");
    expect(comments[0]!.body).toContain("Please confirm");
  });

  it.each(["canceled", "inconclusive", "error"] as const)(
    "never marks %s successful",
    async (verdict) => {
      const { make, transports } = fixture();
      await make({ ...base, source: "staging" }).commit!.notify({
        batchId: "batch",
        runs: [{ runId: "run", verdict }],
      });
      expect(transports.github.status).toHaveBeenCalledWith(
        expect.objectContaining({ state: "error" }),
        expect.any(AbortSignal)
      );
    }
  );

  it.each([
    [["error"], "1 flow, 0 failed, 1 error"],
    [["failed", "error", "error", "passed"], "4 flows, 1 failed, 2 errors"],
  ] as const)(
    "counts execution errors separately in commit status: %j",
    async (verdicts, description) => {
      const { make, transports } = fixture();
      await make({ ...base, source: "staging" }).commit!.notify({
        batchId: "batch",
        runs: verdicts.map((verdict, index) => ({ runId: `run-${index}`, verdict })),
      });
      expect(transports.github.status).toHaveBeenCalledWith(
        expect.objectContaining({ description }),
        expect.any(AbortSignal)
      );
    }
  );

  it("gives each directly notified new flow a separate five-second deadline", async () => {
    vi.useFakeTimers();
    try {
      const { transports, comments } = fixture();
      const list = vi.mocked(transports.github.comments);
      const create = vi.mocked(transports.github.createComment);
      const originalList = list.getMockImplementation()!;
      const originalCreate = create.getMockImplementation()!;
      list.mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        args[1].throwIfAborted();
        return originalList(...args);
      });
      create.mockImplementation(async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        args[1].throwIfAborted();
        return originalCreate(...args);
      });
      const runs = Array.from({ length: 8 }, (_, index) => ({
        runId: `run-${index}`,
        verdict: "passed" as const,
      }));
      const notifier = resultNotifiers(
        "project",
        { ...base, source: "new-flow", pullRequest: 12 },
        transports,
        {
          details: Object.fromEntries(
            runs.map((run, index) => [run.runId, { flow: `flow.f${index}` }])
          ),
        }
      );
      const work = expect(notifier.pr!.notify({ batchId: "batch", runs })).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(6400);
      await work;
      expect(comments).toHaveLength(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a timed out transport without issuing a late comment create", async () => {
    vi.useFakeTimers();
    try {
      const { make, transports } = fixture();
      let release!: (value: { comments: QaComment[] }) => void;
      vi.mocked(transports.github.comments).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      );
      const work = make({ ...base, source: "pr-label", pullRequest: 12 }).pr!.notify(summary);
      const failure = expect(work).rejects.toThrow("QA result delivery failed");
      await vi.advanceTimersByTimeAsync(5000);
      await failure;
      release({ comments: [] });
      await Promise.resolve();
      expect(transports.github.createComment).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("preserves an explicit consumer status context and updates its existing comment", async () => {
  const { make, comments, transports } = fixture();
  await make({ ...base, source: "staging", checkContext: "custom/smoke" }).commit!.notify(summary);
  expect(transports.github.status).toHaveBeenCalledWith(
    expect.objectContaining({ context: "custom/smoke" }),
    expect.any(AbortSignal)
  );
  const notifier = make({ ...base, source: "pr-label", pullRequest: 12 }).pr!;
  await notifier.notify(summary);
  await notifier.notify(summary);
  expect(comments).toHaveLength(1);
  expect(comments[0]!.body).toMatch(/^<!-- open-qa:result:/);
  expect(transports.github.updateComment).toHaveBeenCalledTimes(1);
});
