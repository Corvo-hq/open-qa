import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { chromium } from "playwright";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { type AgentRuntime } from "@corvo/qa-engine";
import { toolResultSchema } from "@corvo/qa-engine/protocol";
import { FileRunReader } from "@corvo/qa-inspect/server";
import { findingCommand } from "./finding-command";
import { findingDraft } from "@corvo/qa-inspect/server";
import { explore } from "./explore";
import { FileRunStore } from "./adapters/file-run-store";
import { startApp } from "../examples/local-web/server";

const charter = fileURLToPath(
  new URL("../examples/local-web/.qa/charters/workshop.yaml", import.meta.url)
);
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "exploration-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function mcpCall(
  mcp: { url: string; token: string },
  tool: string,
  args: Record<string, unknown>
) {
  const res = await fetch(mcp.url, {
    method: "POST",
    headers: {
      authorization: "Bearer " + mcp.token,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: { view: "page", ...args } },
    }),
  });
  const body = await res.json();
  return toolResultSchema.parse(JSON.parse(body.result.content[0].text));
}

it.each(["steps", "time", "completed"] as const)(
  "retains the observed UI failure and replay when exploration ends with %s",
  async (ending) => {
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const clock = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 300000 ? deadline.signal : timeout(ms)));
    const site = await startApp();
    try {
      await writeFile(
        join(root, "config.yaml"),
        JSON.stringify({
          projectId: "synthetic-workshop",
          targets: { local: { url: site.url, allow: ["127.0.0.1"] } },
        })
      );
      const runtime: AgentRuntime = {
        id: "fake",
        async start({ system, mcp }) {
          expect(system).toContain("first-time user");
          const call = mcpCall.bind(null, mcp);
          return {
            close: async () => {},
            async *turn(mission) {
              expect(mission).toContain("workshop starts");
              const snapshot = await call("view_snapshot", {});
              if (!snapshot.ok) throw new Error("Snapshot failed");
              const before = await call("view_text", {});
              const ref = String(snapshot.data.text).match(
                /button "Show schedule".*?ref=(e\d+)/
              )?.[1];
              expect(ref).toBeTruthy();
              const click = await call("web_click", { ref });
              expect(click).toMatchObject({
                ok: true,
                data: { snapshot: expect.stringContaining("Show schedule") },
              });
              const after = await call("view_text", {});
              if (!before.ok || !after.ok || before.data.text !== after.data.text)
                throw new Error("Page content changed after the click");
              const finding = {
                title: "Show schedule does nothing",
                category: "functional",
                severity: "medium",
                reproductionSteps: ["Open workshop help", "Click Show schedule"],
                expected: "A schedule appears",
                description: "The help page remains unchanged",
              };
              expect(await call("report_finding", finding)).toMatchObject({ ok: true });
              await call("report_finding", { ...finding, title: "SHOW  SCHEDULE DOES NOTHING" });
              const guide = String(snapshot.data.text).match(
                /link "Read the guide".*?ref=(e\d+)/
              )?.[1];
              expect(guide).toBeTruthy();
              const opened = await call("web_click", { ref: guide });
              expect(opened).toMatchObject({
                ok: true,
                data: { snapshot: expect.stringContaining("Guide not found") },
              });
              await call("report_finding", {
                ...finding,
                title: "Help guide is missing",
                reproductionSteps: ["Open workshop help", "Follow Read the guide"],
                expected: "The guide opens",
                description: "Guide not found",
              });
              if (ending === "time") deadline.abort();
              yield { kind: "turn_end", reason: "done" };
            },
          };
        },
      };
      const result = await explore(charter, { root, runtime, steps: ending === "steps" ? 8 : 12 });
      expect(result.stop).toBe(ending);
      expect(result.findings.map((f) => f.title)).toEqual([
        "Show schedule does nothing",
        "Help guide is missing",
      ]);
      const [finding] = result.findings;
      expect(finding).toMatchObject({
        title: "Show schedule does nothing",
        replay: { view: "page" },
        shots: [expect.any(String)],
      });
      const reader = new FileRunReader(root);
      const run = await reader.readRun(result.runId);
      const guideFinding = result.findings[1]!;
      expect(
        run.projection.events.some(
          (e) => e.kind === "network" && e.status === 404 && guideFinding.eventSeqs.includes(e.seq)
        )
      ).toBe(true);
      expect(run.result).toBeNull();
      expect(run.projection.verdict).toBeNull();
      expect(run.projection.status.status).toBe("explored");
      expect(run.findings).toEqual(result.findings);
      if (ending === "completed") {
        const firstDraft = findingDraft(run, { finding: 1 }, "issue");
        expect(firstDraft.body).toContain("Show schedule");
        expect(firstDraft.body).not.toContain("Read the guide");
        expect(firstDraft.body).not.toContain("report.html");
        const { stdout } = await promisify(execFile)(process.execPath, [
          "--import",
          "tsx",
          fileURLToPath(new URL("./cli.ts", import.meta.url)),
          "finding",
          result.runId,
          "--root",
          root,
          "--finding",
          "2",
          "--format",
          "issue",
        ]);
        expect(stdout).toContain("Help guide is missing");
        expect(stdout).toContain("The guide opens");
        expect(stdout).toContain("Source: finding:" + result.runId.replace("_", "\\_") + ":2");
      }

      const evidence = run.projection.events.filter((e) => finding!.eventSeqs.includes(e.seq));
      expect(evidence.some((e) => e.kind === "action" && e.tool === "web_click")).toBe(true);
      expect(evidence.some((e) => e.kind === "network")).toBe(true);
      expect(
        evidence.some((e) => e.kind === "console" && e.text.includes("Schedule unavailable"))
      ).toBe(true);
      expect(evidence.at(-1)?.t).toBe(finding!.replay!.to);
      expect(finding!.replay!.from).toBeLessThan(finding!.replay!.to);

      const dir = join(root, "runs", result.runId, "stage");
      expect((await stat(join(dir, finding!.shots[0]!))).size).toBeGreaterThan(0);
      expect(
        JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")).views[0].segments.length
      ).toBeGreaterThan(0);
      await expect(new FileRunStore(root).appendEvents(result.runId, [])).rejects.toThrow(
        "finished"
      );
    } finally {
      clock.mockRestore();
      await site.close();
    }
  },
  60000
);

it("applies the target's sensitive selectors to exploration screenshots and recordings", async () => {
  const fixtureText = "Example private banner";
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(
      '<!doctype html><p style="margin:0">Public workshop heading</p>' +
        '<div class="private-banner" style="position:absolute; left:20px; top:20px;' +
        'width:160px; height:80px; background:#f00">' +
        fixtureText +
        "</div>"
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await writeFile(
      join(root, "config.yaml"),
      JSON.stringify({
        projectId: "exploration-mask",
        targets: {
          local: {
            url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
            allow: ["127.0.0.1"],
            sensitiveSelectors: [".private-banner"],
          },
        },
      })
    );
    const runtime: AgentRuntime = {
      id: "fake",
      async start({ mcp }) {
        return {
          close: async () => {},
          async *turn() {
            expect(
              await mcpCall(mcp, "report_finding", {
                title: "Workshop details unavailable",
                category: "functional",
                severity: "medium",
                reproductionSteps: ["Open the workshop"],
                expected: "Schedule is visible",
                description: "Schedule is missing",
              })
            ).toMatchObject({ ok: true, shotMasked: true });
            yield { kind: "turn_end", reason: "done" };
          },
        };
      },
    };
    const result = await explore(charter, { root, runtime });
    expect(result.findings).toHaveLength(1);
    const stage = join(root, "runs", result.runId, "stage");
    const screenshot = join(stage, result.findings[0]!.shots[0]!);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const [masked, background] = await page.evaluate(
        async (png) => {
          const img = new Image();
          img.src = "data:image/png;base64," + png;
          await img.decode();
          const ctx = document.createElement("canvas").getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          return [100, 220].map((x) => [...ctx.getImageData(x, 60, 1, 1).data]);
        },
        await readFile(screenshot, "base64")
      );
      expect(masked).toEqual([0, 0, 0, 255]);
      expect(background).toEqual([255, 255, 255, 255]);
    } finally {
      await browser.close();
    }

    const recordingDir = join(stage, "views", "page");
    const blocks = (await readdir(recordingDir)).filter((name) => name.endsWith(".ndjson.gz"));
    const recording = (
      await Promise.all(
        blocks.map(async (name) => gunzipSync(await readFile(join(recordingDir, name))).toString())
      )
    ).join("\n");
    expect(recording).toContain("Public workshop heading");
    expect(recording).not.toContain(fixtureText);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60000);

it("validates both budgets and target allow list before starting a stage", async () => {
  await writeFile(
    join(root, "config.yaml"),
    JSON.stringify({ targets: { local: { url: "https://example.test", allow: ["other.test"] } } })
  );
  await expect(explore(charter, { root, steps: 0 })).rejects.toThrow();
  await expect(explore(charter, { root, minutes: Infinity })).rejects.toThrow();
  await expect(explore(charter, { root })).rejects.toThrow("outside the target");
});

it("finalizes an expired wall-clock budget without starting an agent", async () => {
  await writeFile(
    join(root, "config.yaml"),
    JSON.stringify({ targets: { local: { url: "http://localhost", allow: ["localhost"] } } })
  );
  const result = await explore(charter, {
    root,
    minutes: 0.000001,
    runtime: {
      id: "fake",
      start() {
        throw new Error("Unexpected runtime start");
      },
    },
  });
  expect(result).toMatchObject({ stop: "time", findings: [] });
  expect((await new FileRunStore(root).getRun(result.runId))?.exploration?.stop).toBe("time");
});

it("passes numeric CLI limits and persona to the API and prints the machine-readable report", async () => {
  const { createCli } = await import("./cli-program");
  const result = { runId: "fixture", stop: "steps" as const, findings: [], finishedAt: 123 };
  const api = vi.fn(async () => result);
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await createCli({ explore: api }).parseAsync(
      [
        "explore",
        charter,
        "--root",
        root,
        "--target",
        "preview",
        "--persona",
        "keyboard",
        "--minutes",
        "2.5",
        "--steps",
        "3",
      ],
      { from: "user" }
    );
    expect(api).toHaveBeenCalledWith(charter, {
      root,
      target: "preview",
      persona: "keyboard",
      minutes: 2.5,
      steps: 3,
      signal: expect.any(AbortSignal),
    });
    expect(output).toHaveBeenCalledWith(JSON.stringify(result));
  } finally {
    output.mockRestore();
  }
});

it("rejects scope expansion and a starting URL that leaves the target", async () => {
  await writeFile(
    join(root, "config.yaml"),
    JSON.stringify({
      targets: { local: { url: "https://app.example.test", allow: ["*.example.test"] } },
    })
  );
  const file = join(root, "narrow.yaml");
  for (const scope of [
    { hosts: ["other.test", "app.example.test"] },
    { hosts: ["other.example.test"] },
    { startPath: "//other.test/path" },
  ]) {
    await writeFile(file, JSON.stringify({ name: "Help", mission: "Find help", ...scope }));
    await expect(explore(file, { root })).rejects.toThrow(/target|allow list/);
  }
});

it.each([true, false])(
  "keeps the recording usable after a denied navigation (protected target %s)",
  async (protectedTarget) => {
    const methods: string[] = [];
    let ready!: () => void;
    const finished = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const server = createServer((req, res) => {
      methods.push(req.method!);
      res.setHeader("content-type", "text/html");
      if (req.url === "/workshop-help/syntheticlongpathsegment")
        res.end(
          `<h1>Help</h1><a href="http://outside.invalid/">Outside</a>
          <button onclick="location.href='http://outside.invalid/'">Immediate</button>
          <button onclick="setTimeout(()=>location.href='http://outside.invalid/',15)">Delayed</button>
          <a href="/redirect">Redirect</a>
          <form action="/redirect"><button>Form redirect</button></form>
          <form action="/save" method="post"><button>Save</button></form>
          <a target="_blank" href="http://outside.invalid/">Popup</a>
          <button onclick="document.querySelector('iframe').src='http://outside.invalid/'">Frame</button><iframe></iframe>
          <output></output><button onclick="document.querySelector('output').textContent='Button worked'">Probe</button>
          <form onsubmit="event.preventDefault();document.querySelector('output').textContent='Handled Action'"><input name="action"><button>Action</button></form>
          <form onsubmit="event.preventDefault();document.querySelector('output').textContent='Handled Method'"><input name="method"><button>Method</button></form>
          <form action="javascript:void(0)" onsubmit="document.querySelector('output').textContent='Handled JS'"><button>JS</button></form>
          <a href="http://outside.invalid/" onclick="event.preventDefault();document.querySelector('output').textContent='Handled Link'">Link</a>
          <form action="http://outside.invalid/" onsubmit="event.preventDefault();document.querySelector('output').textContent='Handled Form'"><button>Form</button></form>
          <form action="/save" method="post" onsubmit="event.preventDefault();document.querySelector('output').textContent='Handled Post'"><button>Post</button></form>
          <script>fetch("/save",{method:"POST"}).catch(()=>{}).finally(()=>fetch("/ready"))</script>`
        );
      else if (req.url?.split("?")[0] === "/redirect") {
        res.writeHead(302, { location: "http://outside.invalid/" }).end();
      } else {
        res.end();
        if (req.url === "/ready") ready();
      }
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      await writeFile(
        join(root, "config.yaml"),
        JSON.stringify({
          targets: { preview: { url, allow: ["127.0.0.1"], prodSafeOnly: protectedTarget } },
        })
      );
      const file = join(root, "locked.yaml");
      await writeFile(
        file,
        JSON.stringify({
          name: "Help",
          mission: "Check controls",
          readOnly: !protectedTarget,
          steps: 128,
          startPath: "/workshop-help/syntheticlongpathsegment",
        })
      );
      const report = await explore(file, {
        root,
        target: "preview",
        runtime: {
          id: "fake",
          async start({ mcp, system }) {
            expect(system).toContain("QA blocks writes");
            return {
              async close() {},
              async *turn() {
                await finished;
                const click = async (label: string) => {
                  const snapshot = await mcpCall(mcp, "view_snapshot", {});
                  const ref =
                    snapshot.ok &&
                    String(snapshot.data.text).match(
                      new RegExp('"' + label + '".*?ref=([a-z0-9]+)')
                    )?.[1];
                  expect(ref, label).toBeTruthy();
                  return mcpCall(mcp, "web_click", { ref });
                };
                for (const label of [
                  "Outside",
                  "Immediate",
                  "Delayed",
                  "Redirect",
                  "Form redirect",
                  "Save",
                  "Popup",
                  "Frame",
                ]) {
                  const result = await click(label);
                  if (label === "Popup" || (label === "Delayed" && result.ok))
                    expect(result).toMatchObject({
                      ok: true,
                      data: { navigationNotice: expect.stringContaining("QA blocked") },
                    });
                  else if (label !== "Frame")
                    expect(result, label).toMatchObject({
                      ok: false,
                      error: { code: "url_forbidden" },
                    });
                  expect(await click("Probe"), label).toMatchObject({ ok: true });
                  expect(await mcpCall(mcp, "view_text", {})).toMatchObject({
                    ok: true,
                    data: { text: expect.stringContaining("Button worked") },
                  });
                }
                for (const label of ["Action", "Method", "JS", "Link", "Form", "Post"]) {
                  expect(await click(label), label).toMatchObject({ ok: true });
                  expect(await mcpCall(mcp, "view_text", {})).toMatchObject({
                    ok: true,
                    data: { text: expect.stringContaining("Handled " + label) },
                  });
                }
                yield { kind: "turn_end", reason: "done" };
              },
            };
          },
        },
      });
      expect(report.stop).toBe("completed");
      const events = await new FileRunStore(root).readEvents(report.runId);
      const opened = events.find((e) => e.kind === "view_opened");
      expect(opened?.pagePathHash).toMatch(/^[a-f0-9]{64}$/);
      expect(opened?.pagePathHash).not.toBe(
        createHash("sha256").update("/workshop-help/syntheticlongpathsegment").digest("hex")
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "action",
          tool: "web_click",
          data: expect.objectContaining({
            pagePath: "/workshop-help/[omitted]",
            pagePathHash: opened!.pagePathHash,
          }),
        })
      );

      expect(new Set(methods)).toEqual(new Set(["GET"]));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  60000
);

it.each(["SIGTERM", "SIGHUP", "SIGINT"] as const)(
  "forwards %s to the running exploration",
  async (sig) => {
    const { createCli } = await import("./cli-program");
    const saved = process.exitCode;
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await createCli({
        explore: async (_, options) => {
          process.emit(sig, sig);
          expect(options?.signal?.aborted).toBe(true);
          return { runId: "fixture", finishedAt: 0, stop: "canceled", findings: [] };
        },
      }).parseAsync(["explore", "--charter", "Inspect help"], { from: "user" });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = saved;
      out.mockRestore();
    }
  }
);

it("preserves findings and the replay when SIGINT reaches the terminal process group", async () => {
  const app = await startApp();
  await writeFile(
    join(root, "config.yaml"),
    JSON.stringify({ targets: { local: { url: app.url, allow: ["127.0.0.1"] } } })
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      import.meta.resolve("tsx"),
      fileURLToPath(new URL("./testbed/explore-interrupt.fixture.ts", import.meta.url)),
      "explore",
      charter,
      "--root",
      root,
    ],
    { detached: true, stdio: ["ignore", "pipe", "pipe"] }
  );
  let sent = false,
    output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (!sent && output.includes("Finding recorded")) {
      sent = true;
      process.kill(-child.pid!, "SIGINT");
    }
  });
  try {
    expect(await once(child, "exit")).toEqual([1, null]);
    expect(sent).toBe(true);
    const [run] = await new FileRunStore(root).listRuns();
    expect(run?.exploration?.stop).toBe("canceled");
    expect(run!.findings[0]?.title).toBe("Missing guide");
    expect(
      (await stat(join(root, "runs", run!.run.id, "stage/manifest.json"))).size
    ).toBeGreaterThan(0);
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid)
      process.kill(-child.pid, "SIGKILL");
    await app.close();
  }
}, 30000);

it("keeps a finding after an automatic blocked navigation without reloading", async () => {
  let gets = 0;
  let release!: () => void;
  const server = createServer((req, res) => {
    if (req.url === "/gate") {
      release = () => res.end("go");
      return;
    }
    if (req.url === "/") gets++;
    res.setHeader("content-type", "text/html");
    res.end(
      '<h1>Login</h1><script>fetch("/gate").then(()=>location.href="http://outside.invalid/")</script>'
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    await writeFile(
      join(root, "config.yaml"),
      JSON.stringify({ targets: { local: { url, allow: ["127.0.0.1"] } } })
    );
    const report = await explore(undefined, {
      root,
      charter: "Inspect login",
      runtime: {
        id: "fake",
        async start({ mcp }) {
          return {
            async close() {},
            async *turn() {
              await vi.waitFor(() => expect(release).toBeTypeOf("function"));
              release();
              await new Promise((resolve) => setTimeout(resolve, 200));
              expect(
                await mcpCall(mcp, "report_finding", {
                  title: "Login unavailable",
                  description: "Login cannot finish",
                  expected: "Login opens",
                  reproductionSteps: ["Open login"],
                  severity: "low",
                  category: "functional",
                })
              ).toMatchObject({
                ok: true,
                data: {
                  navigationNotice: expect.stringMatching(/url_forbidden.*incomplete.*web_goto/),
                },
              });
              yield { kind: "turn_end", reason: "done" };
            },
          };
        },
      },
    });
    expect(gets).toBe(1);
    expect(report.findings[0]?.title).toBe("Login unavailable");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 20000);

it("blocks every draft and GitHub publication when a finding quotes a private project value", async () => {
  const marker = "synthetic-workshop-password";
  const server = createServer((_, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<p>" + marker + "</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    await writeFile(
      join(root, "config.yaml"),
      JSON.stringify({ targets: { local: { url, allow: ["127.0.0.1"] } } })
    );
    await writeFile(join(root, ".env.local"), "QA_TEST_PASSWORD=" + marker, { mode: 0o600 });
    await expect(
      explore(undefined, {
        root,
        charter: "Inspect the banner",
        runtime: {
          id: "fake",
          async start({ mcp }) {
            return {
              async close() {},
              async *turn() {
                const page = await mcpCall(mcp, "view_text", {});
                if (!page.ok || page.data.text !== marker)
                  throw new Error("Expected the test banner");
                expect(
                  await mcpCall(mcp, "report_finding", {
                    title: "Unexpected banner",
                    description: String(page.data.text),
                    expected: "A welcome message",
                    reproductionSteps: ["Open the site"],
                    severity: "medium",
                    category: "content",
                  })
                ).toMatchObject({ ok: true });
                yield { kind: "turn_end", reason: "done" };
              },
            };
          },
        },
      })
    ).rejects.toThrow(/run\.metadata\.artifactScan.*run\.json.*hooks\/registry\.json.*publicEnv/);
    const [stored] = await new FileRunStore(root).listRuns();
    expect(stored?.findings[0]?.description).toBe(marker);
    expect(stored?.run.metadata?.artifactScan).toMatchObject({ status: "secret-leak" });
    const id = stored!.run.id;
    const provider = { openIssue: vi.fn() };
    const approve = vi.fn(async () => true);
    for (const format of ["issue", "pr", "flow"] as const)
      await expect(
        findingCommand(id, { root, finding: "1", format }, provider, approve)
      ).rejects.toThrow("blocked by the run secret scan");
    await expect(
      findingCommand(
        id,
        { root, finding: "1", format: "issue", github: "fixture/test" },
        provider,
        approve
      )
    ).rejects.toThrow("requires a passing artifact scan");
    expect(approve).not.toHaveBeenCalled();
    expect(provider.openIssue).not.toHaveBeenCalled();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30000);

it("uses the report-time page after navigation and preserves it across scrolling", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "http://outside.invalid/" }).end();
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end('<!doctype html><main style="height:2400px">Scroll this page</main>');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    await writeFile(
      join(root, "config.yaml"),
      JSON.stringify({ targets: { local: { url, allow: ["127.0.0.1"] } } })
    );
    const result = await explore(undefined, {
      root,
      charter: "Check page titles",
      runtime: {
        id: "fake",
        async start({ mcp }) {
          return {
            async close() {},
            async *turn() {
              const call = mcpCall.bind(null, mcp);
              const report = () =>
                call("report_finding", {
                  title: "No page title",
                  severity: "low",
                  category: "content",
                  description: "Empty title",
                  expected: "Page title",
                  reproductionSteps: ["Open page"],
                });
              expect(await report()).toMatchObject({ ok: true });
              expect(await call("web_scroll", { deltaY: 450 })).toMatchObject({ ok: true });
              expect(await report()).toMatchObject({ ok: true });
              expect(await call("web_goto", { url: url + "/other" })).toMatchObject({ ok: true });
              expect(await report()).toMatchObject({ ok: true });
              const denied = await call("web_goto", { url: "http://outside.invalid/" });
              expect(denied).toMatchObject({
                ok: false,
                error: {
                  code: "url_forbidden",
                  message: expect.stringContaining("current page has not changed"),
                },
              });
              expect(await call("web_goto", { url: url + "/redirect" })).toMatchObject({
                ok: false,
                error: {
                  code: "url_forbidden",
                  message: expect.stringContaining("page may be incomplete"),
                },
              });
              const reopened = await call("web_goto", { url: url + "/other" });
              expect(reopened).toMatchObject({ ok: true });
              expect(reopened).not.toHaveProperty("data.navigationNotice");
              yield { kind: "turn_end", reason: "done" };
            },
          };
        },
      },
    });
    const events = (await new FileRunStore(root).readEvents(result.runId)).filter(
      (e) => e.kind === "action" && e.tool === "report_finding"
    );
    const hashes = events.map((e) => e.kind === "action" && e.data?.pagePathHash);
    expect(hashes).toHaveLength(3);
    expect(hashes[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(hashes[1]).toBe(hashes[0]);
    expect(hashes[2]).toMatch(/^[a-f0-9]{64}$/);
    expect(hashes[2]).not.toBe(hashes[0]);
    expect(result.findings).toHaveLength(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 30000);
