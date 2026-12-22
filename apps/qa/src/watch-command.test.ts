import { expect, it, vi } from "vitest";
import { watchCommand } from "./watch-command";
import type { FileRun } from "./adapters/file-run-store";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const event = (seq: number) => ({
  kind: "run_phase" as const,
  phase: "running" as const,
  seq,
  t: seq,
  by: "conductor" as const,
});
it("tails newly committed events once, prints the screen once and drains before finishing", async () => {
  let tick = 0;
  const output = vi.fn();
  const screen = vi.fn(async () => ({
    url: "https://4101-fake.e2b.app/watch",
    token: "a".repeat(64),
  }));
  const store = {
    getRun: vi.fn(
      async () =>
        ({
          run: { id: "run-1", flow: "flow", startedAt: 0 },
          findings: [],
          classification: null,
          classificationLabels: [],
          eventIndex: { lastSeq: tick + 1, count: tick + 1, bytes: 0, lastT: 0 },
          ...(tick ? { result: { verdict: "passed", finishedAt: 1 } } : {}),
        }) as FileRun
    ),
    readEvents: vi.fn(async (_id: string, after: number) =>
      [event(1), ...(tick ? [event(2)] : [])].filter((e) => e.seq > after)
    ),
  };
  expect(
    await watchCommand(
      "run-1",
      {},
      {
        store,
        output,
        screen,
        wait: async () => {
          tick++;
        },
      }
    )
  ).toBe(0);
  expect(JSON.stringify(output.mock.calls)).not.toContain("a".repeat(64));
  expect(JSON.stringify(output.mock.calls)).not.toContain("4101-fake.e2b.app");
  const url = new URL(output.mock.calls[0][0].split(": ").at(-1)!);
  expect(url.hostname).toBe("127.0.0.1");
  expect(url.search + url.hash + url.username + url.password).toBe("");
  await expect(fetch(url)).rejects.toThrow();
  expect(output.mock.calls.map(([line]) => line)).toEqual([
    expect.stringContaining("E2B screen"),
    JSON.stringify(event(1)),
    JSON.stringify(event(2)),
  ]);
  expect(screen).toHaveBeenCalledOnce();
  expect(store.readEvents.mock.calls.map(([, after]) => after)).toEqual([0, 1]);
});
it("never prints a legacy private watch URL containing a reusable bearer", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-watch-legacy-"));
  const token = "b".repeat(64);
  let finished = false;
  const output = vi.fn();
  try {
    await mkdir(join(root, ".watch"), { mode: 0o700 });
    await writeFile(
      join(root, ".watch/run.json"),
      JSON.stringify({ url: `https://4101-fake.e2b.app/watch#${token}` }),
      { mode: 0o600 }
    );
    const store = {
      getRun: async () =>
        ({
          run: { id: "run", flow: "flow", startedAt: 0 },
          findings: [],
          classification: null,
          classificationLabels: [],
          eventIndex: { lastSeq: 0, count: 0, bytes: 0, lastT: 0 },
          ...(finished ? { result: { verdict: "passed", finishedAt: 1 } } : {}),
        }) as FileRun,
      readEvents: async () => [],
    };
    expect(
      await watchCommand(
        "run",
        { root },
        {
          store,
          output,
          wait: async () => {
            finished = true;
          },
        }
      )
    ).toBe(0);
    const stdout = JSON.stringify(output.mock.calls);
    expect(stdout).not.toContain(token);
    expect(stdout).not.toContain("4101-fake.e2b.app");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("resumes a remote run after a sequence without duplicates", async () => {
  const output = vi.fn();
  const call = vi.fn(async (path: string) =>
    path.includes("/events")
      ? { schemaVersion: 1, projectId: "project", runId: "run", events: [event(2)], next: 2 }
      : {
          schemaVersion: 1,
          projectId: "project",
          id: "run",
          flow: "flow",
          startedAt: 0,
          lastSeq: 2,
          result: { verdict: "passed", finishedAt: 1 },
        }
  );
  expect(
    await watchCommand("run", { remote: true, after: "1" }, { client: { call } as never, output })
  ).toBe(0);
  expect(output).toHaveBeenCalledOnce();
  expect(JSON.parse(output.mock.calls[0][0])).toEqual(event(2));
  expect(call).toHaveBeenCalledWith("/runs/run/events?after=1&limit=1000");
});
it("stops a waiting watch on cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  expect(await watchCommand("run", {}, { signal: controller.signal })).toBe(130);
});
it("rejects invalid IDs and negative resume cursors before I/O", async () => {
  await expect(watchCommand("../escape")).rejects.toThrow();
  await expect(watchCommand("run", { after: "-1" })).rejects.toThrow();
});

it("keeps remote watch stdout free of credentials and proxies frames through authenticated run routes", async () => {
  let finished = false;
  const output = vi.fn();
  const frames = [{ view: "alice.web", png: "fake-png" }];
  const call = vi.fn(async (path: string) => {
    if (path.endsWith("/screen")) return { available: true };
    if (path.endsWith("/screen/frames")) return frames;
    if (path.includes("/events"))
      return { schemaVersion: 1, projectId: "project", runId: "run", events: [], next: 0 };
    return {
      schemaVersion: 1,
      projectId: "project",
      id: "run",
      flow: "flow",
      startedAt: 0,
      lastSeq: 0,
      result: finished ? { verdict: "passed", finishedAt: 1 } : null,
    };
  });
  await watchCommand(
    "run",
    { remote: true },
    {
      client: { call } as never,
      output,
      wait: async () => {
        const url = output.mock.calls[0][0].split(": ").at(-1)!;
        const headers = { Origin: new URL(url).origin, "Sec-Fetch-Site": "same-origin" };
        const session = await fetch(new URL("/session", url), { method: "POST", headers });
        const cookie = session.headers.get("set-cookie")!.split(";")[0];
        const response = await fetch(new URL("/frames", url), {
          headers: { ...headers, Cookie: cookie },
        });
        expect(await response.json()).toEqual(frames);
        finished = true;
      },
    }
  );
  expect(call).toHaveBeenCalledWith(
    "/runs/run/screen/frames",
    "GET",
    undefined,
    undefined,
    expect.any(AbortSignal)
  );
  const stdout = JSON.stringify(output.mock.calls);
  for (const token of ["a".repeat(64), "actor-token", "conductor-token", "identity-token"])
    expect(stdout).not.toContain(token);
  const url = new URL(output.mock.calls[0][0].split(": ").at(-1)!);
  expect(url.hostname).toBe("127.0.0.1");
  expect(url.search + url.hash).toBe("");
});

it("drains a finished exploration without waiting for a flow verdict", async () => {
  const output = vi.fn();
  const store = {
    getRun: async () =>
      ({
        exploration: { stop: "steps", finishedAt: 10 },
        eventIndex: { lastSeq: 1 },
      }) as FileRun,
    readEvents: async () => [event(1)],
  };
  expect(
    await watchCommand(
      "run-1",
      {},
      {
        store,
        output,
        wait: async () => {
          throw new Error("Polled a finished exploration");
        },
      }
    )
  ).toBe(0);
  expect(output).toHaveBeenCalledWith(JSON.stringify(event(1)));
});
