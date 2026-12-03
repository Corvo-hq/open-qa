import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderRegistry, type NotificationEvent } from "@corvo/qa-engine";
import { QaDatabase, migrateQa, migrationsFolder } from "../db/database";
import { postgresFixture } from "../db/testing/postgres";
import { PgResultNotifications } from "./result-notifications";
import type { ResultContext, ResultTransports, QaComment } from "../result-notifier";
import { PgJobQueue } from "./queue";
import { startQaWorker } from "./worker";
import { createWebhookNotification } from "../webhook-notification";

let fixture: Awaited<ReturnType<typeof postgresFixture>>;
let a: QaDatabase;
let b: QaDatabase;
const context: ResultContext = {
  source: "staging",
  repository: "example/product",
  commit: "a".repeat(40),
  target: "staging",
};
const comments: QaComment[] = [];
const deliveryErrors = vi.fn<(message: string) => void>();
const transports: ResultTransports = {
  github: {
    appId: 1045,
    status: vi.fn(async () => {}),
    comments: vi.fn(async () => ({ comments })),
    createComment: vi.fn(async ({ body }) => {
      comments.push({ id: comments.length + 1, appId: 1045, body });
    }),
    updateComment: vi.fn(async ({ id, body }) => {
      comments.find((c) => c.id === id)!.body = body;
    }),
  },
  discord: { send: vi.fn(async () => {}) },
};
const delivery = (db = a, links: Record<string, { reportUrl?: string; replayUrl?: string }> = {}) =>
  new PgResultNotifications(db, {
    projects: ["project"],
    transports: () => transports,
    onError: deliveryErrors,
    presentation: async () => ({ publicOrigins: ["https://reports.example.org"], runs: links }),
  });
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
describe("result notifications with local PostgreSQL", () => {
  beforeAll(async () => {
    fixture = await postgresFixture();
    if (!fixture) throw new Error("Result notification tests require local Docker PostgreSQL");
    a = new QaDatabase(fixture.url);
    b = new QaDatabase(fixture.url);
    await migrateQa(a);
  }, 120_000);
  afterAll(async () => {
    await Promise.all([a?.close(), b?.close()]);
    await fixture?.cleanup();
  });
  beforeEach(async () => {
    await a.pool.query("TRUNCATE qa.batches,qa.runs,qa.jobs CASCADE");
    vi.clearAllMocks();
    comments.length = 0;
  });
  async function seed(id = "batch", project = "project", flow = "public-site.home") {
    await a.pool.query(
      "INSERT INTO qa.batches(project_id,id,trigger,commit,target) VALUES($1,$2,'pr-label',$3,'staging')",
      [project, id, context.commit]
    );
    await a.pool.query(
      "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES($1,$2,$2,$3,0,'passed')",
      [project, id, flow]
    );
    await a.pool.query(
      "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) VALUES($1,$2,$2,'done',clock_timestamp())",
      [project, id]
    );
  }
  it("routes events by project and retries a webhook from the shared queue after restart", async () => {
    await seed();
    await seed("other-batch", "other");
    await a.pool.query("UPDATE qa.runs SET verdict='failed' WHERE project_id='project'");
    const url = "https://example.test/private-hook";
    const secret = "test-only-notification-secret-1787";
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error(`${url} ${secret}`))
      .mockResolvedValue(new Response(null, { status: 204 }));
    const deliver = vi.fn(async (_event: NotificationEvent) => {});
    const registry = new ProviderRegistry().register({
      apiVersion: 1,
      id: "demo-notifications",
      version: "1.0.0",
      notifications: [
        createWebhookNotification({ url, secret, fetch }),
        { id: "archive", deliver },
      ],
    });
    const options = {
      projects: ["project", "other"],
      transports: () => transports,
      onError: deliveryErrors,
      presentation: async () => ({
        publicOrigins: ["https://reports.example.org"],
        runs: {
          batch: {
            reportUrl: "https://reports.example.org/report",
            replayUrl: "https://internal.example/replay",
          },
        },
      }),
    };
    const initial = new PgResultNotifications(a, {
      ...options,
      notifications: {
        project: {
          registry,
          routes: {
            "batch.completed": ["archive"],
            "flow.failed": ["webhook"],
          },
        },
      },
    });
    await initial.enqueue("project", "batch", context);
    await initial.enqueue("project", "batch", context);
    await initial.enqueue("other", "other-batch");
    await expect(initial.drain()).rejects.toThrow("QA result delivery failed");
    await a.pool.query("UPDATE qa.result_notifications SET available_at=clock_timestamp()");
    const restarted = new PgResultNotifications(b, {
      ...options,
      notifications: { project: { registry, routes: {} } },
    });
    await restarted.drain();
    await restarted.drain();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0][0]).toMatchObject({
      project: "project",
      batch: "batch",
      kind: "batch.completed",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][1]?.body).toBe(fetch.mock.calls[1][1]?.body);
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      version: 1,
      id: expect.stringMatching(/^[0-9a-f]{64}$/),
      project: "project",
      batch: "batch",
      kind: "flow.failed",
      flows: [
        {
          flow: "public-site.home",
          run: "batch",
          verdict: "failed",
          quarantined: false,
          links: { report: "https://reports.example.org/report" },
        },
      ],
    });
    expect(transports.github.status).toHaveBeenCalledTimes(1);
    expect(transports.discord.send).toHaveBeenCalledTimes(1);
    const { rows } = await a.pool.query(
      "SELECT channel,kind,provider,context,attempts FROM qa.result_notifications ORDER BY provider"
    );
    expect(rows).toMatchObject([
      {
        channel: expect.stringMatching(/^event-/),
        kind: "batch.completed",
        provider: "archive",
        context: {},
        attempts: 0,
      },
      { channel: "commit", provider: "commit", attempts: 0 },
      { channel: "discord", provider: "discord", attempts: 0 },
      {
        channel: expect.stringMatching(/^event-/),
        kind: "flow.failed",
        provider: "webhook",
        context: {},
        attempts: 1,
      },
    ]);
    expect(JSON.stringify([rows, deliveryErrors.mock.calls])).not.toContain(secret);
    expect(JSON.stringify([rows, deliveryErrors.mock.calls])).not.toContain(url);
    expect((await a.pool.query("SELECT * FROM qa.result_notification_flows")).rows).toEqual([]);
  });
  it.each([undefined, "open-qa/smoke", "custom/smoke"])(
    "preserves the supplied status context %s and resolves the default only at delivery",
    async (checkContext) => {
      await seed();
      const input = { ...context, ...(checkContext && { checkContext }) };
      const resolved = checkContext ?? "open-qa/smoke";
      await delivery().enqueue("project", "batch", input);
      expect((await a.pool.query("SELECT context FROM qa.result_notifications")).rows).toEqual([
        { context: input },
        { context: input },
      ]);
      await delivery(b).enqueue("project", "batch", input);
      await expect(
        delivery().enqueue("project", "batch", { ...context, checkContext: "changed/smoke" })
      ).rejects.toThrow("QA result registration failed");
      await delivery(b).drain();
      expect(transports.github.status).toHaveBeenCalledWith(
        expect.objectContaining({ context: resolved }),
        expect.any(AbortSignal)
      );
    }
  );
  it("uses the neutral default for missing queued context across restart and retry", async () => {
    await seed();
    await a.pool.query(
      "INSERT INTO qa.result_notifications(project_id,batch_id,channel,context) VALUES('project','batch','commit',$1)",
      [context]
    );
    await delivery(b).enqueue("project", "batch", context);
    await delivery().enqueue("project", "batch", context);
    vi.mocked(transports.github.status).mockRejectedValueOnce(new Error("offline"));
    await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
    await a.pool.query("UPDATE qa.result_notifications SET available_at=clock_timestamp()");
    await delivery(b).drain();
    expect(transports.github.status).toHaveBeenCalledTimes(2);
    for (const [status] of vi.mocked(transports.github.status).mock.calls)
      expect(status.context).toBe("open-qa/smoke");
    expect((await a.pool.query("SELECT context FROM qa.result_notifications")).rows).toEqual([
      { context },
      { context },
    ]);
  });
  it.each(["staging", "new-flow"] as const)(
    "loads persisted budget reasons for %s delivery",
    async (source) => {
      await seed();
      await a.pool.query("UPDATE qa.runs SET verdict='error',error_reason='budget'");
      await delivery().enqueue(
        "project",
        "batch",
        source === "staging" ? context : { ...context, source, pullRequest: 12 }
      );
      await delivery().drain();
      const body =
        source === "staging"
          ? vi.mocked(transports.discord.send).mock.calls[0]?.[0].content
          : comments[0]?.body;
      expect(body).toContain("error (budget exhausted)");
    }
  );
  it("waits for all jobs, cleanup and retries; sends each channel once across workers and restart", async () => {
    await seed();
    await delivery().enqueue("project", "batch", context);
    await a.pool.query("UPDATE qa.jobs SET cleaned_at=NULL");
    await delivery().drain();
    expect(transports.github.status).not.toHaveBeenCalled();
    await a.pool.query("UPDATE qa.jobs SET cleaned_at=clock_timestamp()");
    await a.pool.query(
      "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at) VALUES('project','retry','batch','public-site.home',1)"
    );
    await a.pool.query(
      "INSERT INTO qa.jobs(project_id,id,run_id,retry_of) VALUES('project','retry','retry','batch')"
    );
    await delivery().drain();
    expect(transports.github.status).not.toHaveBeenCalled();
    await a.pool.query("UPDATE qa.jobs SET state='done',cleaned_at=clock_timestamp()");
    await a.pool.query("UPDATE qa.runs SET verdict='passed'");
    await Promise.all([delivery().drain(), delivery(b).drain()]);
    await delivery().drain();
    expect(transports.github.status).toHaveBeenCalledTimes(1);
    expect(transports.discord.send).toHaveBeenCalledTimes(1);
    expect(vi.mocked(transports.discord.send).mock.calls[0]![0].content).toContain(
      "1 flow, 0 failed"
    );
  });
  it("keeps successful channels complete and retries only the failed channel without raw errors", async () => {
    await seed();
    await delivery().enqueue("project", "batch", context);
    vi.mocked(transports.discord.send).mockRejectedValueOnce(new Error("secret-token"));
    await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
    expect(
      (
        await a.pool.query(
          "SELECT channel FROM qa.result_notifications WHERE completed_at IS NOT NULL"
        )
      ).rows
    ).toEqual([{ channel: "commit" }]);
    await a.pool.query("UPDATE qa.result_notifications SET available_at=clock_timestamp()");
    await delivery().drain();
    expect(transports.github.status).toHaveBeenCalledTimes(1);
    expect(transports.discord.send).toHaveBeenCalledTimes(2);
  });
  it("persists idempotent registration, scopes projects, and leaves remote runs silent", async () => {
    await seed();
    await delivery().enqueue("project", "batch", context);
    await delivery().enqueue("project", "batch", context);
    expect((await a.pool.query("SELECT * FROM qa.result_notifications")).rowCount).toBe(2);
    await expect(
      delivery().enqueue("project", "batch", { ...context, commit: "b".repeat(40) })
    ).rejects.toThrow("QA result registration failed");
    await expect(delivery().enqueue("other", "batch", context)).rejects.toThrow(
      "QA result registration failed"
    );
    await seed("remote");
    await delivery().enqueue("project", "remote", { ...context, source: "remote" });
    expect(
      (await a.pool.query("SELECT * FROM qa.result_notifications WHERE batch_id='remote'")).rowCount
    ).toBe(0);
  });
  it("serializes simultaneous PR batches and does not let an older completion overwrite the newest result", async () => {
    await seed("older");
    await seed("newer");
    await a.pool.query("UPDATE qa.batches SET commit=$1 WHERE id='newer'", ["b".repeat(40)]);
    await a.pool.query(
      "UPDATE qa.batches SET created_at=created_at-interval '1 day' WHERE id='older'"
    );
    const pr = { ...context, source: "pr-label", pullRequest: 12 } as const;
    await delivery().enqueue("project", "older", pr);
    await delivery().enqueue("project", "newer", { ...pr, commit: "b".repeat(40) });
    await Promise.all([delivery().drain(), delivery(b).drain()]);
    await delivery().drain();
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("bbbbbbb");
  });
  it.each(["createComment", "updateComment"] as const)(
    "keeps one latest PR comment when an older %s is blocked",
    async (operation) => {
      const pr = { ...context, source: "pr-label", pullRequest: 12 } as const;
      if (operation === "updateComment") {
        await seed("initial");
        await delivery().enqueue("project", "initial", pr);
        await delivery().drain();
        expect(comments).toHaveLength(1);
      }
      await seed("older");
      await delivery().enqueue("project", "older", pr);
      await seed("newer");
      await a.pool.query(
        "UPDATE qa.batches SET commit=$1,created_at=created_at+interval '1 day' WHERE id='newer'",
        ["b".repeat(40)]
      );
      await a.pool.query("UPDATE qa.runs SET verdict=NULL WHERE id='newer'");
      await a.pool.query("UPDATE qa.jobs SET state='running',cleaned_at=NULL WHERE id='newer'");
      await delivery().enqueue("project", "newer", { ...pr, commit: "b".repeat(40) });

      const entered = barrier();
      const release = barrier();
      const waitAtBarrier = async () => {
        entered.resolve();
        await release.promise;
      };
      if (operation === "createComment") {
        const fake = vi.mocked(transports.github.createComment);
        const mutate = fake.getMockImplementation()!;
        fake.mockImplementationOnce(async (...args) => {
          await waitAtBarrier();
          await mutate(...args);
        });
      } else {
        const fake = vi.mocked(transports.github.updateComment);
        const mutate = fake.getMockImplementation()!;
        fake.mockImplementationOnce(async (...args) => {
          await waitAtBarrier();
          await mutate(...args);
        });
      }
      const olderDelivery = delivery().drain();
      try {
        await entered.promise;
        const writesBeforeCompletion =
          vi.mocked(transports.github.createComment).mock.calls.length +
          vi.mocked(transports.github.updateComment).mock.calls.length;
        await b.transaction(async (client) => {
          await client.query("UPDATE qa.runs SET verdict='passed' WHERE id='newer'");
          await client.query(
            "UPDATE qa.jobs SET state='done',cleaned_at=clock_timestamp() WHERE id='newer'"
          );
        });
        await delivery(b).drain();
        expect(
          vi.mocked(transports.github.createComment).mock.calls.length +
            vi.mocked(transports.github.updateComment).mock.calls.length
        ).toBe(writesBeforeCompletion);
        expect(
          (
            await b.pool.query(
              "SELECT batch_id FROM qa.result_notifications WHERE completed_at IS NOT NULL AND batch_id IN ('older','newer')"
            )
          ).rows
        ).toEqual([]);
      } finally {
        release.resolve();
        await olderDelivery;
      }
      await delivery(b).drain();
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain("bbbbbbb");
      expect(transports.github.createComment).toHaveBeenCalledTimes(1);
      expect(transports.github.updateComment).toHaveBeenCalledTimes(
        operation === "createComment" ? 1 : 2
      );
      expect(
        (
          await a.pool.query(
            "SELECT batch_id FROM qa.result_notifications WHERE completed_at IS NOT NULL AND batch_id IN ('older','newer') ORDER BY batch_id"
          )
        ).rows
      ).toEqual([{ batch_id: "newer" }, { batch_id: "older" }]);
    }
  );

  it("does not overwrite the delivered newer result when the older batch finishes last", async () => {
    const pr = { ...context, source: "pr-label", pullRequest: 12 } as const;
    await seed("older");
    await seed("newer");
    await a.pool.query(
      "UPDATE qa.batches SET created_at=created_at-interval '1 day' WHERE id='older'"
    );
    await a.pool.query("UPDATE qa.batches SET commit=$1 WHERE id='newer'", ["b".repeat(40)]);
    await a.pool.query("UPDATE qa.runs SET verdict=NULL WHERE id='older'");
    await a.pool.query("UPDATE qa.jobs SET state='running',cleaned_at=NULL WHERE id='older'");
    await delivery().enqueue("project", "older", pr);
    await delivery().enqueue("project", "newer", { ...pr, commit: "b".repeat(40) });
    await delivery(b).drain();
    expect(comments).toHaveLength(1);
    const latest = { ...comments[0]! };
    expect(latest.body).toContain("bbbbbbb");
    await a.transaction(async (client) => {
      await client.query("UPDATE qa.runs SET verdict='failed' WHERE id='older'");
      await client.query(
        "UPDATE qa.jobs SET state='done',cleaned_at=clock_timestamp() WHERE id='older'"
      );
    });
    await delivery().drain();
    expect(comments).toEqual([latest]);
    expect(transports.github.createComment).toHaveBeenCalledTimes(1);
    expect(transports.github.updateComment).not.toHaveBeenCalled();
    expect(
      (
        await a.pool.query(
          "SELECT completed_at IS NOT NULL AS completed FROM qa.result_notifications WHERE batch_id='older'"
        )
      ).rows
    ).toEqual([{ completed: true }]);
  });
  it("does not send while a run has no job or verdict", async () => {
    await seed();
    await a.pool.query("DELETE FROM qa.jobs");
    await delivery().enqueue("project", "batch", context);
    await delivery().drain();
    expect(transports.github.status).not.toHaveBeenCalled();
  });

  it("preserves the new-flow confirmation and evidence when the next PR label completes", async () => {
    const pr = { ...context, source: "pr-label", pullRequest: 12 } as const;
    const results = delivery(a, {
      first: {
        reportUrl: "https://reports.example.org/first/report.html",
        replayUrl: "https://reports.example.org/first/replay",
      },
    });
    await seed("first");
    await results.enqueue("project", "first", { ...pr, source: "new-flow" });
    await results.drain();
    const confirmation = { ...comments[0]! };
    expect(confirmation.body).toContain("Please confirm");
    expect(confirmation.body).toContain("Report: https://reports.example.org/first/report.html");
    expect(confirmation.body).toContain("Replay: https://reports.example.org/first/replay");
    await seed("label");
    await a.pool.query("UPDATE qa.batches SET commit=$1 WHERE id='label'", ["b".repeat(40)]);
    await results.enqueue("project", "label", { ...pr, commit: "b".repeat(40) });
    await results.drain();
    expect(comments).toHaveLength(2);
    expect(comments.find((comment) => comment.id === confirmation.id)).toEqual(confirmation);
    expect(comments.find((comment) => comment.id !== confirmation.id)!.body).toContain(
      "Smoke · staging · bbbbbbb"
    );
  });

  it("delivers a late new-flow confirmation even after a newer label receipt", async () => {
    const pr = { ...context, source: "pr-label", pullRequest: 12 } as const;
    await seed("first");
    await a.pool.query(
      "UPDATE qa.batches SET created_at=created_at-interval '1 day' WHERE id='first'"
    );
    await a.pool.query("UPDATE qa.jobs SET cleaned_at=NULL WHERE id='first'");
    await delivery().enqueue("project", "first", { ...pr, source: "new-flow" });
    await seed("label");
    await delivery().enqueue("project", "label", pr);
    await delivery(b).drain();
    const label = { ...comments[0]! };
    await a.pool.query("UPDATE qa.jobs SET cleaned_at=clock_timestamp() WHERE id='first'");
    await delivery().drain();
    expect(comments).toHaveLength(2);
    expect(comments.find((comment) => comment.id === label.id)).toEqual(label);
    expect(comments.find((comment) => comment.id !== label.id)!.body).toContain("Please confirm");
  });

  it.each(["already delivered", "pending", "finishes late"])(
    "preserves different new flows when the older batch is %s",
    async (timing) => {
      const pr = { ...context, source: "new-flow", pullRequest: 12 } as const;
      const results = delivery(
        a,
        Object.fromEntries(
          ["older", "newer"].map((id) => [
            id,
            {
              reportUrl: `https://reports.example.org/${id}/report.html`,
              replayUrl: `https://reports.example.org/${id}/replay`,
            },
          ])
        )
      );
      await seed("older", "project", "public-site.home");
      await a.pool.query(
        "UPDATE qa.batches SET created_at=created_at-interval '1 day' WHERE id='older'"
      );
      await results.enqueue("project", "older", pr);
      if (timing === "already delivered") await results.drain();
      if (timing === "finishes late")
        await a.pool.query("UPDATE qa.jobs SET cleaned_at=NULL WHERE id='older'");
      await seed("newer", "project", "public-site.changelog");
      await results.enqueue("project", "newer", pr);
      await results.drain();
      await a.pool.query("UPDATE qa.jobs SET cleaned_at=clock_timestamp() WHERE id='older'");
      await results.drain();
      expect(comments).toHaveLength(2);
      for (const [id, flow] of [
        ["older", "public-site.home"],
        ["newer", "public-site.changelog"],
      ]) {
        const body = comments.find((comment) => comment.body.includes(`- ${flow}:`))!.body;
        expect(body).toContain("Please confirm");
        expect(body).toContain(`Report: https://reports.example.org/${id}/report.html`);
        expect(body).toContain(`Replay: https://reports.example.org/${id}/replay`);
      }
      await delivery(b).drain();
      expect(transports.github.createComment).toHaveBeenCalledTimes(2);
      expect(transports.github.updateComment).not.toHaveBeenCalled();
    }
  );

  it.each([false, true])(
    "replaces only the shared flow across overlapping batches (older delivered: %s)",
    async (delivered) => {
      const pr = { ...context, source: "new-flow", pullRequest: 12 } as const;
      await seed("older");
      await a.pool.query(
        "UPDATE qa.batches SET created_at=created_at-interval '1 day' WHERE id='older'"
      );
      await a.pool.query(
        "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES('project','other','older','public-site.changelog',0,'passed')"
      );
      await a.pool.query(
        "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) VALUES('project','other','other','done',clock_timestamp())"
      );
      await delivery().enqueue("project", "older", pr);
      if (delivered) await delivery().drain();
      else await a.pool.query("UPDATE qa.jobs SET cleaned_at=NULL WHERE id='older'");
      await seed("newer");
      await a.pool.query("UPDATE qa.batches SET commit=$1 WHERE id='newer'", ["b".repeat(40)]);
      await delivery().enqueue("project", "newer", { ...pr, commit: "b".repeat(40) });
      await delivery().drain();
      await a.pool.query("UPDATE qa.jobs SET cleaned_at=clock_timestamp() WHERE id='older'");
      await delivery(b).drain();
      expect(comments).toHaveLength(2);
      const home = comments.find((comment) => comment.body.includes("- public-site.home:"))!;
      const changelog = comments.find((comment) =>
        comment.body.includes("- public-site.changelog:")
      )!;
      expect(home.body).toContain("bbbbbbb");
      expect(home.body).not.toContain("public-site.changelog");
      expect(changelog.body).toContain("aaaaaaa");
      expect(changelog.body).not.toContain("public-site.home");
      expect(transports.github.createComment).toHaveBeenCalledTimes(2);
      expect(transports.github.updateComment).toHaveBeenCalledTimes(delivered ? 1 : 0);
    }
  );

  it("keeps a partially delivered newer flow after the remaining flow is abandoned", async () => {
    const pr = { ...context, source: "new-flow", pullRequest: 12 } as const;
    await seed("older", "project", "flow.alpha");
    await a.pool.query(
      "UPDATE qa.batches SET created_at=created_at-interval '1 day' WHERE id='older'"
    );
    await a.pool.query("UPDATE qa.jobs SET cleaned_at=NULL WHERE id='older'");
    await delivery().enqueue("project", "older", pr);
    await seed("newer", "project", "flow.alpha");
    await a.pool.query("UPDATE qa.batches SET commit=$1 WHERE id='newer'", ["b".repeat(40)]);
    await a.pool.query(
      "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES('project','beta','newer','flow.beta',1,'passed')"
    );
    await a.pool.query(
      "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) VALUES('project','beta','beta','done',clock_timestamp())"
    );
    await delivery().enqueue("project", "newer", { ...pr, commit: "b".repeat(40) });
    const create = vi.mocked(transports.github.createComment);
    const mutate = create.getMockImplementation()!;
    create.mockImplementation(async (...args) => {
      if (args[0].body.includes("- flow.beta:")) throw new Error("fake beta failure");
      await mutate(...args);
    });
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
        await a.pool.query("UPDATE qa.result_notifications SET available_at=clock_timestamp()");
        await a.pool.query(
          "UPDATE qa.result_notification_flows SET available_at=clock_timestamp()"
        );
      }
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toContain("bbbbbbb");
      await a.pool.query("UPDATE qa.jobs SET cleaned_at=clock_timestamp() WHERE id='older'");
      await delivery(b).drain();
      expect(comments[0]!.body).toContain("bbbbbbb");
      expect(transports.github.updateComment).not.toHaveBeenCalled();
      expect(
        (
          await a.pool.query(
            "SELECT batch_id,flow,outcome,attempts,abandoned_at IS NOT NULL AS abandoned FROM qa.result_notification_flows ORDER BY batch_id,flow"
          )
        ).rows
      ).toEqual([
        {
          batch_id: "newer",
          flow: "flow.alpha",
          outcome: "delivered",
          attempts: 0,
          abandoned: false,
        },
        { batch_id: "newer", flow: "flow.beta", outcome: null, attempts: 5, abandoned: true },
        {
          batch_id: "older",
          flow: "flow.alpha",
          outcome: "superseded",
          attempts: 0,
          abandoned: false,
        },
      ]);
      expect(
        (
          await a.pool.query(
            "SELECT completed_at IS NULL AS incomplete,abandoned_at IS NOT NULL AS abandoned FROM qa.result_notifications WHERE batch_id='newer'"
          )
        ).rows
      ).toEqual([{ incomplete: true, abandoned: true }]);
      await delivery().drain();
      expect(comments).toHaveLength(1);
      create.mockImplementation(mutate);
      await a.transaction(async (client) => {
        await client.query(
          "UPDATE qa.result_notification_flows SET attempts=0,abandoned_at=NULL,available_at=clock_timestamp() WHERE batch_id='newer' AND completed_at IS NULL AND abandoned_at IS NOT NULL"
        );
        await client.query(
          "UPDATE qa.result_notifications SET attempts=0,abandoned_at=NULL,available_at=clock_timestamp() WHERE batch_id='newer'"
        );
      });
      await delivery(b).drain();
      expect(comments).toHaveLength(2);
      expect(comments[0]!.body).toContain("bbbbbbb");
      expect(transports.github.updateComment).not.toHaveBeenCalled();
      expect(
        (
          await a.pool.query(
            "SELECT completed_at IS NOT NULL AS complete,abandoned_at FROM qa.result_notifications WHERE batch_id='newer'"
          )
        ).rows
      ).toEqual([{ complete: true, abandoned_at: null }]);
    } finally {
      create.mockImplementation(mutate);
    }
  });

  it("does not suppress an older flow just because a newer flow is pending", async () => {
    const pr = { ...context, source: "new-flow", pullRequest: 12 } as const;
    await seed("older");
    await a.pool.query(
      "UPDATE qa.batches SET created_at=created_at-interval '1 day' WHERE id='older'"
    );
    await delivery().enqueue("project", "older", pr);
    await seed("newer");
    await a.pool.query("UPDATE qa.batches SET commit=$1 WHERE id='newer'", ["b".repeat(40)]);
    await delivery().enqueue("project", "newer", { ...pr, commit: "b".repeat(40) });
    vi.mocked(transports.github.createComment).mockRejectedValueOnce(new Error("fake failure"));
    await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("aaaaaaa");
  });

  it("delivers eight new flows through slow GitHub calls with separate deadlines", async () => {
    await seed("batch", "project", "flow.a");
    for (const flow of ["b", "c", "d", "e", "f", "g", "h"]) {
      await a.pool.query(
        "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES('project',$1,'batch',$2,1,'passed')",
        [flow, `flow.${flow}`]
      );
      await a.pool.query(
        "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) VALUES('project',$1,$1,'done',clock_timestamp())",
        [flow]
      );
    }
    await delivery().enqueue("project", "batch", {
      ...context,
      source: "new-flow",
      pullRequest: 12,
    });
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
    try {
      await expect(delivery().drain()).resolves.toBeUndefined();
      expect(comments).toHaveLength(8);
      await delivery(b).drain();
      expect(create).toHaveBeenCalledTimes(8);
      expect(transports.github.updateComment).not.toHaveBeenCalled();
    } finally {
      list.mockImplementation(originalList);
      create.mockImplementation(originalCreate);
    }
  }, 20_000);

  it("continues past a failed first flow and retries only that flow after restart", async () => {
    await seed("batch", "project", "flow.alpha");
    await a.pool.query(
      "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES('project','beta','batch','flow.beta',1,'passed')"
    );
    await a.pool.query(
      "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) VALUES('project','beta','beta','done',clock_timestamp())"
    );
    await delivery().enqueue("project", "batch", {
      ...context,
      source: "new-flow",
      pullRequest: 12,
    });
    vi.mocked(transports.github.createComment).mockRejectedValueOnce(
      new Error("fake alpha failure")
    );
    deliveryErrors.mockImplementationOnce(() => {
      throw new Error("fake sink failure");
    });
    await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("flow.beta");
    expect(
      (
        await a.pool.query(
          "SELECT flow,outcome,attempts FROM qa.result_notification_flows ORDER BY flow"
        )
      ).rows
    ).toEqual([
      { flow: "flow.alpha", outcome: null, attempts: 1 },
      { flow: "flow.beta", outcome: "delivered", attempts: 0 },
    ]);
    await delivery(b).drain();
    expect(transports.github.createComment).toHaveBeenCalledTimes(2);
    await a.pool.query(
      "UPDATE qa.result_notification_flows SET available_at=clock_timestamp() WHERE outcome IS NULL"
    );
    await a.pool.query("UPDATE qa.result_notifications SET available_at=clock_timestamp()");
    await Promise.all([delivery().drain(), delivery(b).drain()]);
    await delivery().drain();
    expect(comments).toHaveLength(2);
    expect(transports.github.createComment).toHaveBeenCalledTimes(3);
    expect(transports.github.updateComment).not.toHaveBeenCalled();
    expect(
      (
        await a.pool.query(
          "SELECT completed_at IS NOT NULL AS complete FROM qa.result_notifications"
        )
      ).rows
    ).toEqual([{ complete: true }]);
  });

  it("upgrades legacy new-flow receipts without replaying completed flows or resetting retry budgets", async () => {
    const database = `notification_upgrade_${randomUUID().replaceAll("-", "")}`;
    await a.pool.query(`CREATE DATABASE ${database}`);
    const url = new URL(fixture!.url);
    url.pathname = `/${database}`;
    const previous = new QaDatabase(url.toString());
    const folder = await mkdtemp(join(tmpdir(), "qa-notification-upgrade-"));
    try {
      await mkdir(join(folder, "meta"));
      const journal = JSON.parse(
        await readFile(join(migrationsFolder, "meta/_journal.json"), "utf8")
      );
      journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 12);
      await writeFile(join(folder, "meta/_journal.json"), JSON.stringify(journal));
      for (const entry of journal.entries)
        await copyFile(
          join(migrationsFolder, `${entry.tag}.sql`),
          join(folder, `${entry.tag}.sql`)
        );
      await migrateQa(previous, folder);
      for (const [id, completed, abandoned, attempts, pr, age] of [
        ["old", true, false, 0, 12, 5],
        ["latest", true, false, 0, 12, 4],
        ["pending", false, false, 2, 12, 3],
        ["abandoned", false, true, 5, 12, 2],
        ["other-pr", true, false, 0, 13, 1],
      ] as const) {
        await previous.pool.query(
          "INSERT INTO qa.batches(project_id,id,trigger,commit,target,created_at) VALUES('project',$1,'pr-label',$2,'staging',clock_timestamp()-$3*interval '1 day')",
          [id, context.commit, age]
        );
        await previous.pool.query(
          "INSERT INTO qa.runs(project_id,id,batch_id,flow,started_at,verdict) VALUES('project',$1,$1,'flow.alpha',0,'passed')",
          [id]
        );
        await previous.pool.query(
          "INSERT INTO qa.jobs(project_id,id,run_id,state,cleaned_at) VALUES('project',$1,$1,'done',clock_timestamp())",
          [id]
        );
        await previous.pool.query(
          "INSERT INTO qa.result_notifications(project_id,batch_id,channel,context,completed_at,abandoned_at,attempts,available_at) VALUES('project',$1,'pr',$2,CASE WHEN $3 THEN clock_timestamp() END,CASE WHEN $4 THEN clock_timestamp() END,$5,clock_timestamp()+interval '1 day')",
          [id, { ...context, source: "new-flow", pullRequest: pr }, completed, abandoned, attempts]
        );
      }
      await migrateQa(previous);
      await migrateQa(previous);
      expect(
        (
          await previous.pool.query(
            "SELECT DISTINCT channel, kind, provider FROM qa.result_notifications"
          )
        ).rows
      ).toEqual([{ channel: "pr", kind: "batch.completed", provider: "pr" }]);
      expect(
        (
          await previous.pool.query(
            "SELECT batch_id,outcome,attempts,abandoned_at IS NOT NULL AS abandoned FROM qa.result_notification_flows ORDER BY batch_id"
          )
        ).rows
      ).toEqual([
        { batch_id: "abandoned", outcome: null, attempts: 5, abandoned: true },
        { batch_id: "latest", outcome: "delivered", attempts: 0, abandoned: false },
        { batch_id: "old", outcome: "superseded", attempts: 0, abandoned: false },
        { batch_id: "other-pr", outcome: "delivered", attempts: 0, abandoned: false },
        { batch_id: "pending", outcome: null, attempts: 2, abandoned: false },
      ]);
      expect(
        (
          await previous.pool.query(
            "SELECT bool_and(f.available_at=n.available_at) AS preserved FROM qa.result_notification_flows f JOIN qa.result_notifications n USING(project_id,batch_id,channel)"
          )
        ).rows
      ).toEqual([{ preserved: true }]);
      await delivery(previous).drain();
      expect(transports.github.createComment).not.toHaveBeenCalled();
    } finally {
      await previous.close();
      await rm(folder, { recursive: true, force: true });
    }
  }, 20_000);

  it("continues the drain after onError throws and still reports the delivery failure", async () => {
    await seed();
    await delivery().enqueue("project", "batch", context);
    vi.mocked(transports.github.status).mockRejectedValueOnce(new Error("fake failure"));
    deliveryErrors.mockImplementationOnce(() => {
      throw new Error("callback-secret");
    });
    await expect(delivery().drain()).rejects.toEqual(new Error("QA result delivery failed"));
    expect(transports.discord.send).toHaveBeenCalledTimes(1);
    expect(
      (
        await a.pool.query(
          "SELECT channel FROM qa.result_notifications WHERE completed_at IS NOT NULL"
        )
      ).rows
    ).toEqual([{ channel: "discord" }]);
  });

  it("abandons a permanently failing channel after five attempts, including after restart", async () => {
    await seed();
    await delivery().enqueue("project", "batch", { ...context, source: "nightly" });
    const send = vi.mocked(transports.discord.send);
    for (let attempt = 0; attempt < 6; attempt++)
      send.mockRejectedValueOnce(new Error("https://discord.com/api/webhooks/12345/FAKE_SECRET"));
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
        await a.pool.query(
          "UPDATE qa.result_notifications SET available_at=clock_timestamp()-interval '1 day'"
        );
      }
      await expect(delivery(b).drain()).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledTimes(5);
      expect(deliveryErrors.mock.calls.map(([message]) => message)).toEqual([
        "QA result delivery failed: project_id=project batch=batch channel=discord attempt=1 retry-in=900s",
        "QA result delivery failed: project_id=project batch=batch channel=discord attempt=2 retry-in=1800s",
        "QA result delivery failed: project_id=project batch=batch channel=discord attempt=3 retry-in=3600s",
        "QA result delivery failed: project_id=project batch=batch channel=discord attempt=4 retry-in=7200s",
        "QA_RESULT_DELIVERY_ABANDONED project_id=project batch=batch channel=discord attempt=5",
      ]);
      expect(
        (
          await a.pool.query(
            "SELECT attempts,abandoned_at IS NOT NULL AS abandoned,completed_at FROM qa.result_notifications"
          )
        ).rows
      ).toEqual([{ attempts: 5, abandoned: true, completed_at: null }]);
      send.mockReset().mockImplementation(async () => {});
      await a.pool.query(
        "UPDATE qa.result_notifications SET attempts=0,abandoned_at=NULL,available_at=clock_timestamp() WHERE completed_at IS NULL AND abandoned_at IS NOT NULL"
      );
      await delivery(b).drain();
      await delivery().drain();
      expect(send).toHaveBeenCalledTimes(1);
      expect(
        (
          await a.pool.query(
            "SELECT attempts,abandoned_at,completed_at IS NOT NULL AS completed FROM qa.result_notifications"
          )
        ).rows
      ).toEqual([{ attempts: 0, abandoned_at: null, completed: true }]);
    } finally {
      send.mockReset().mockImplementation(async () => {});
    }
  });

  it("backs off failed deliveries exponentially and does not send before the next due time", async () => {
    await seed();
    await delivery().enqueue("project", "batch", { ...context, source: "nightly" });
    for (const seconds of [900, 1800, 3600, 7200]) {
      vi.mocked(transports.discord.send).mockRejectedValueOnce(new Error("fake failure"));
      await expect(delivery().drain()).rejects.toThrow("QA result delivery failed");
      const next = await a.pool.query<{ seconds: number }>(
        "SELECT extract(epoch FROM available_at-clock_timestamp())::float AS seconds FROM qa.result_notifications"
      );
      expect(next.rows[0]!.seconds).toBeGreaterThan(seconds - 5);
      expect(next.rows[0]!.seconds).toBeLessThanOrEqual(seconds);
      const calls = vi.mocked(transports.discord.send).mock.calls.length;
      await delivery(b).drain();
      expect(transports.discord.send).toHaveBeenCalledTimes(calls);
      await a.pool.query(
        "UPDATE qa.result_notifications SET available_at=clock_timestamp()-interval '1 day'"
      );
    }
  });

  it("runs delivery from worker maintenance and drains it on shutdown", async () => {
    await seed();
    const results = delivery();
    await results.enqueue("project", "batch", context);
    const worker = startQaWorker({
      queue: new PgJobQueue(a, ["project"]),
      execute: vi.fn(),
      stopAndRevoke: vi.fn(),
      prune: async () => {},
      notifyResults: () => results.drain(),
      maintenanceMs: 20,
      pollMs: 20,
    });
    try {
      await vi.waitFor(() => expect(transports.discord.send).toHaveBeenCalledTimes(1));
    } finally {
      await worker.stop();
    }
    expect(
      (await a.pool.query("SELECT * FROM qa.result_notifications WHERE completed_at IS NOT NULL"))
        .rowCount
    ).toBe(2);
  });
});
