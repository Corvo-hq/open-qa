import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { SecretRedactor, type AgentRuntime, type AgentEvent } from "@corvo/qa-engine";
import {
  findingSchema,
  toolResultSchema,
  type Condition,
  type JsonObject,
  type RunEvent,
} from "@corvo/qa-engine/protocol";
import { FileRunReader, findingDraft } from "@corvo/qa-inspect/server";
import { ScriptedRuntime } from "@corvo/qa-engine/testing";
import { FileRunStore } from "./adapters/file-run-store";
import { scanRunArtifacts } from "./artifact-scan";
import { findingCommand, githubProvider } from "./finding-command";
import { runCommand } from "./run-command";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "finding-export-"));
  roots.push(root);
  const store = new FileRunStore(root);
  await store.createRun({ id: "receipt", flow: "checkout", startedAt: 0 });
  const context = { by: "agent", actor: "visitor", view: "web", step: "read" } as const;
  await store.appendEvents("receipt", [
    {
      ...context,
      seq: 1,
      t: 1,
      kind: "view_opened",
      type: "page",
      url: "https://fixture.invalid/order?key=fake-query",
    },
    { ...context, seq: 2, t: 2, kind: "step_started" },
    {
      ...context,
      seq: 3,
      t: 3,
      kind: "action",
      tool: "web_click",
      ok: true,
      ms: 1,
      args: { password: "fake-input" },
      target: { layer: "semantic", name: "Receipt" },
      shot: "shots/receipt.png",
    },
    { ...context, seq: 4, t: 4, kind: "console", level: "error", text: "fake-console" },
    {
      ...context,
      seq: 5,
      t: 5,
      kind: "network",
      url: "https://fixture.invalid/?token=fake-query",
      status: 503,
      method: "GET",
      ms: 10,
    },
    {
      ...context,
      seq: 6,
      t: 6,
      kind: "expect_result",
      condition: { type: "web.visible", view: "web", text: "Order confirmed" },
      result: { passed: false, evidence: {} },
    },
    {
      ...context,
      seq: 7,
      t: 7,
      kind: "step_finished",
      status: "failed",
      reason: "Missing receipt for ZmFrZS1pbnB1dA== password=fake-password",
    },
  ]);
  await store.finishRun("receipt", {
    verdict: "failed",
    finishedAt: 8,
    findings: [
      {
        actor: "visitor",
        step: "read",
        category: "other",
        severity: "high",
        description: "Missing receipt",
        eventSeqs: [3, 6],
        shots: ["shots/receipt.png", "../../outside.png"],
        reproductionSteps: ["Read the order receipt"],
      },
    ],
  });
  await store.recordArtifactScan(
    "receipt",
    await scanRunArtifacts(root, "receipt", new SecretRedactor())
  );
  return { root, run: await new FileRunReader(root).readRun("receipt") };
}
it("previews sanitized Markdown, sends only on confirmation and leaves PRs local", async () => {
  const { root, run } = await fixture();
  const provider = { openIssue: vi.fn(async () => "https://example.invalid/issue/1") };
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const approve = vi.fn(async () => false);
  const opts = { root, format: "issue" as const, step: "read" };
  await findingCommand("receipt", opts, provider, approve);
  expect(approve).not.toHaveBeenCalled();
  await findingCommand("receipt", { ...opts, github: "fixture/project" }, provider, approve);
  expect(stderr.mock.calls.map((c) => c[0]).join("")).toContain("## Reproduction");
  expect(stderr.mock.calls.map((c) => c[0]).join("")).toContain("Review hostnames and paths");
  expect(provider.openIssue).not.toHaveBeenCalled();
  approve.mockResolvedValue(true);
  await findingCommand("receipt", { ...opts, github: "fixture/project" }, provider, approve);
  expect(provider.openIssue).toHaveBeenCalledTimes(1);
  expect(provider.openIssue).toHaveBeenCalledWith(
    "fixture/project",
    expect.objectContaining({ body: expect.stringContaining("Network: 503") })
  );
  const output = String(stdout.mock.calls[0][0]);
  for (const text of [
    "click Receipt",
    "Order confirmed",
    "Missing receipt",
    "report.html",
    "Console: error",
    "unmasked secrets",
  ])
    expect(output).toContain(text);
  expect(output).not.toMatch(/fake-|ZmFrZS1pbnB1dA|\.png/);
  const pr = findingDraft(run, { finding: 1 }, "pr", {
    screenshots: true,
    artifactBase: "https://example.invalid/artifacts",
  });
  expect(pr.body).toContain("## Proposed fix");
  expect(pr.body).toContain(
    "https://example.invalid/artifacts/runs/receipt/stage/shots/receipt.png"
  );
  expect(pr.body).not.toContain("outside.png");
  const redactor = new SecretRedactor();
  redactor.add(["receipt"]);
  expect(() => findingDraft(run, { finding: 1 }, "flow", { redactor })).toThrow("altered text");
  expect(
    findingDraft(run, { finding: 1 }, "flow", { redactor, reproduce: ["Read the order"] }).body
  ).not.toContain("receipt");
  expect(
    findingDraft(run, { finding: 1 }, "issue", { redactor, screenshots: true }).body
  ).not.toMatch(/report\.html|\.png/);
  expect(() => findingDraft(run, { step: "missing" }, "issue")).toThrow("failed step");
  expect(() => findingDraft(run, { finding: 0 }, "issue")).toThrow("does not exist");
  expect(() => findingDraft({ ...run, secretScanFailed: true }, { finding: 1 }, "issue")).toThrow(
    "secret scan"
  );
  expect(() =>
    findingDraft(run, { finding: 1 }, "issue", {
      artifactBase: "https://example.invalid/?token=fake",
    })
  ).toThrow("Invalid artifact");
  const declared = findingDraft(run, { finding: 1 }, "flow", {
    expected: "A receipt is readable",
    issueUrl: "https://example.invalid/issues/1",
    reproduce: ["Read the updated receipt"],
  });
  expect(parse(declared.body).story).toContain("https://example.invalid/issues/1");
  expect(parse(declared.body).steps).toEqual([
    { actor: "tester", do: "Read the updated receipt", judge: "A receipt is readable" },
  ]);
});

it("reconstructs legacy findings from recorded actions and keeps unrelated assertions out", async () => {
  const { run } = await fixture();
  const legacy = { ...run.findings[0]!, reproductionSteps: undefined, eventSeqs: [3] };
  const input = { ...run, findings: [legacy] };
  const flow = parse(findingDraft(input, { finding: 1 }, "flow").body);
  expect(flow.steps).toEqual([
    { actor: "tester", do: "click Receipt", judge: expect.stringContaining("Missing receipt") },
  ]);
  expect(flow.views.web.start).toBe("/order");
  const secret = new SecretRedactor();
  secret.add(["Order confirmed"]);
  expect(() => findingDraft(run, { step: "read" }, "flow", { redactor: secret })).toThrow(
    "Supply the expected result"
  );
  expect(() =>
    findingDraft(input, { finding: 1 }, "flow", { reproduce: ["Use {{secrets.example}}"] })
  ).toThrow("template references");
  const original = JSON.stringify(input);
  findingDraft(input, { finding: 1 }, "issue", { screenshots: true });
  expect(JSON.stringify(input)).toBe(original);
});

it("runs the same generated finding flow against broken and repaired local pages", async () => {
  const { root, run } = await fixture();
  const draft = findingDraft(run, { finding: 1 }, "flow");
  expect(parse(draft.body)).toMatchObject({
    status: "draft",
    tier: "T4",
    steps: [
      {
        do: "Read the order receipt",
        expect: [{ "web.visible": { view: "web", text: "Order confirmed" } }],
      },
    ],
  });
  await mkdir(join(root, "drafts"));
  const file = join(root, "drafts", "receipt.flow.yaml");
  await writeFile(file, draft.body);
  let fixed = false;
  const server = createServer((req, res) =>
    res
      .writeHead(200, { "content-type": "text/html" })
      .end(req.url === "/order" && fixed ? "<p>Order confirmed</p>" : "<p>Pending</p>")
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing fixture address");
    await writeFile(
      join(root, "config.yaml"),
      `projectId: fixture\ntargets:\n  local:\n    url: http://127.0.0.1:${addr.port}\n    allow: [127.0.0.1]\n`
    );
    for (const expected of [1, 0]) {
      const lines: string[] = [];
      const status = await runCommand(
        file,
        { root, retries: 0 },
        {
          runtime: new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]),
          reviewer: {
            evaluate: async () => ({
              status: "completed",
              reason: "Reviewed fixture",
              checks: [],
              findings: [],
            }),
          },
          output: (s) => lines.push(s),
        }
      );
      expect(status, lines.join("\n")).toBe(expected);
      const latest = (await new FileRunStore(root).listRuns())[0];
      expect(await new FileRunStore(root).readEvents(latest.run.id)).toContainEqual(
        expect.objectContaining({
          kind: "expect_result",
          result: expect.objectContaining({ passed: fixed }),
        })
      );
      fixed = true;
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}, 90000);

it("routes the installed CLI syntax to a draft and rejects noninteractive publication", async () => {
  const { root } = await fixture();
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const args = [cli, "finding", "receipt", "--root", root, "--finding", "1"];
  const exec = promisify(execFile);
  const { stdout } = await exec(process.execPath, args);
  expect(stdout).toContain("# Missing receipt");
  expect(stdout).not.toContain("shots/receipt.png");
  expect((await exec(process.execPath, [...args, "--screenshots"])).stdout).toContain(
    "shots/receipt.png"
  );
  const alias = await exec(process.execPath, [
    cli,
    "draft",
    "--finding",
    "finding:receipt:1",
    "--root",
    root,
  ]);
  expect(parse(alias.stdout).status).toBe("draft");
  await expect(
    exec(process.execPath, [...args, "--github", "fixture/example"])
  ).rejects.toMatchObject({ stderr: expect.stringContaining("interactive confirmation") });
});

it("feeds the approved Markdown to gh on stdin and suppresses failed provider output", async () => {
  const { root } = await fixture();
  const binary = join(root, "gh");
  vi.stubEnv("PATH", root);
  vi.stubEnv("FAKE_GH_LOG", join(root, "args"));
  vi.stubEnv("FAKE_GH_BODY", join(root, "body"));
  await writeFile(
    binary,
    '#!/bin/sh\nprintf "%s\n" "$@" > "$FAKE_GH_LOG"\n/bin/cat > "$FAKE_GH_BODY"\nprintf "%s\n" https://example.invalid/issues/1\n',
    { mode: 0o700 }
  );
  const draft = { title: "Receipt details", body: "First line\nSecond line" };
  expect(await githubProvider.openIssue("fixture/project", draft)).toBe(
    "https://example.invalid/issues/1"
  );
  expect((await readFile(join(root, "args"), "utf8")).trim().split("\n")).toEqual([
    "issue",
    "create",
    "--repo",
    "fixture/project",
    "--title",
    draft.title,
    "--body-file",
    "-",
  ]);
  expect(await readFile(join(root, "body"), "utf8")).toBe(draft.body);
  await writeFile(binary, "#!/bin/sh\necho fake-private-response >&2\nexit 1\n");
  await expect(githubProvider.openIssue("fixture/project", draft)).rejects.toThrow(
    /^GitHub issue creation did not return success/
  );
});

it.each(["web.no_console_errors", "web.network"])(
  "executes both clicks in the step observed by %s",
  async (type) => {
    const { root, run } = await fixture();
    const ctx = { by: "agent", actor: "visitor", step: "read", view: "web" } as const;
    const actions: RunEvent[] = ["Submit", "Details"].map((name, i) => ({
      ...ctx,
      seq: 3 + 2 * i,
      t: 3 + 2 * i,
      kind: "action",
      tool: "web_click",
      ok: true,
      ms: 1,
      args: {},
      target: { layer: "semantic", name },
    }));
    const condition: Condition =
      type === "web.network"
        ? { type, view: "web", scope: "step", method: "POST", path: "/submit", status: 200 }
        : { type, view: "web" };
    run.projection.events = [
      ...run.projection.events.slice(0, 2),
      actions[0]!,
      {
        ...ctx,
        step: undefined,
        seq: 4,
        t: 4,
        kind: "action",
        tool: "web_click",
        args: { ref: "[ref=e3]" },
        ok: false,
        ms: 1,
      },
      actions[1]!,
      {
        ...ctx,
        kind: "expect_result",
        seq: 6,
        t: 6,
        condition,
        result: { passed: false, evidence: {} },
      },
      run.projection.events.at(-1)!,
    ];
    const file = join(root, "regression.flow.yaml");
    await writeFile(file, findingDraft(run, { step: "read" }, "flow").body);
    let fixed = false;
    const server = createServer((req, res) => {
      if (req.url === "/submit")
        res.writeHead(fixed ? 200 : 500, { "content-type": "text/plain" }).end("submitted");
      else
        res
          .writeHead(200, { "content-type": "text/html" })
          .end(
            `<button onclick="fetch('/submit',{method:'POST'}).then(response=>response.text()).then(()=>document.querySelector('p').textContent='Submitted')">Submit</button><button onclick="this.textContent='Opened'">Details</button><p>Ready</p>`
          );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Missing fixture address");
      await writeFile(
        join(root, "config.yaml"),
        `projectId: fixture\ndefaults:\n  actors: { visitor: { views: [web] } }\ntargets:\n  local:\n    url: http://127.0.0.1:${addr.port}\n    allow: [127.0.0.1]\n`
      );
      const runtime: AgentRuntime = {
        id: "scripted",
        async start({ mcp }) {
          let id = 0;
          async function* call(
            tool: string,
            args: JsonObject
          ): AsyncGenerator<AgentEvent, JsonObject> {
            const response = await fetch(mcp.url, {
              method: "POST",
              signal: AbortSignal.timeout(15000),
              headers: {
                authorization: `Bearer ${mcp.token}`,
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: ++id,
                method: "tools/call",
                params: { name: tool, arguments: args },
              }),
            });
            expect(response.ok).toBe(true);
            const reply = (await response.json()) as {
              result: { content: { type: string; text?: string }[] };
            };
            const text = reply.result.content.find((item) => item.type === "text")?.text;
            const result = toolResultSchema.parse(JSON.parse(text!));
            expect(result.ok, text).toBe(true);
            yield { kind: "tool_call", id: String(id), tool, args, result };
            if (!result.ok) throw new Error("Local fixture tool failed");
            return result.data;
          }

          return {
            async *turn(instruction) {
              for (const name of ["Submit", "Details"]) {
                if (!instruction.includes("click " + name)) continue;
                const data = yield* call("view_snapshot", { view: "tester.web" });
                const ref = String(data.text)
                  .split("\n")
                  .find((l) => l.includes('"' + name + '"'))
                  ?.match(/\[ref=([^\]]+)\]/)?.[1];
                if (!ref) throw new Error("Missing fixture button");
                yield* call("web_click", { view: "tester.web", ref });
                if (name === "Submit")
                  yield* call("web_wait_for", { view: "tester.web", text: "Submitted" });
              }
              yield { kind: "turn_end", reason: "done" };
            },
            async close() {},
          };
        },
      };
      for (fixed of [false, true]) {
        const lines: string[] = [];
        const result = await runCommand(
          file,
          { root, retries: 0, replay: "off" },
          {
            runtime,
            reviewer: {
              evaluate: async () => ({
                status: "completed",
                reason: "fixture",
                checks: [],
                findings: [],
              }),
            },
            output: (s) => lines.push(s),
          }
        );

        const store = new FileRunStore(root);
        const [latest] = await store.listRuns();
        const events = await store.readEvents(latest.run.id);
        expect(
          result,
          lines.join("\n") + JSON.stringify(events.filter((e) => e.kind === "expect_result"))
        ).toBe(fixed ? 0 : 1);
        expect(
          events.filter((e) => e.kind === "action" && e.tool === "web_click" && e.ok)
        ).toHaveLength(2);
        expect(events).toContainEqual(
          expect.objectContaining({
            kind: "expect_result",
            condition: expect.objectContaining({ type }),
            result: expect.objectContaining({ passed: fixed }),
          })
        );
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  },
  90000
);

it("masks shared evidence without registering normal inputs and neutralizes Markdown mentions", async () => {
  const { run } = await fixture();
  const action = run.projection.events.find((e) => e.kind === "action")!;
  const values = ["1", "Alice", "a"];
  for (const value of values)
    run.projection.events.unshift({
      ...action,
      tool: "web_fill",
      target: { layer: "semantic", name: "Quantity" },
      args: { value },
    });
  run.projection.events.unshift({
    ...action,
    tool: "web_fill",
    target: { layer: "semantic", name: "Password" },
    args: { value: "fake-passphrase" },
  });
  const description =
    [
      "Cart 10 instead of 12 for Alice. @someone #123 **bold**",
      "https://example.test/orders?q=fake-query",
      "Bearer fake-bearer",
      "Basic fake-basic",
      "ghp_fakecredential",
      "sk-syntheticcredential",
      "postgres://user:fake-database@database.invalid/data",
      "fake-passphrase",
      "client_secret=fake-client",
      "refresh_token=fake-refresh",
      "sessionid=fake-session",
    ].join("\n") + "\ncontrol\u0007inside";
  run.findings[0]!.description = description;
  const draft = findingDraft(run, { finding: 1 }, "issue", {
    issueUrl: "https://example.invalid/issues/1",
  });
  expect(draft.title).toContain("Cart 10 instead of 12 for Alice");
  expect(draft.body).not.toMatch(/fake-|fakecredential|syntheticcredential|@someone|#123/);
  expect(draft.body).not.toContain(String.fromCharCode(7));
  expect(draft.body).toContain("\\*\\*bold\\*\\*");
  expect(draft.body).toContain("/issues/1");
  expect(() =>
    findingDraft(run, { finding: 1 }, "issue", { artifactBase: "http://example.invalid/" })
  ).toThrow("Invalid artifact");
});
it("requires a valid passing scan and the issue format before invoking the provider", async () => {
  const { root } = await fixture();
  const provider = { openIssue: vi.fn() },
    approve = vi.fn(async () => true);
  const opts = { root, step: "read", github: "fixture/test", format: "issue" as const };
  await expect(
    findingCommand("receipt", { ...opts, format: "pr" }, provider, approve)
  ).rejects.toThrow("requires an issue draft");
  const file = join(root, "runs/receipt/run.json");
  const stored = JSON.parse(await readFile(file, "utf8"));
  for (const scan of [
    undefined,
    { status: "passed" },
    { status: "secret-leak", files: {}, findings: [] },
    { status: "passed", files: {}, findings: [{ file: "events.ndjson", reason: "known-secret" }] },
  ]) {
    stored.run.metadata.artifactScan = scan;
    stored.findings = [{ unknown: "field" }];
    await writeFile(file, JSON.stringify(stored));
    const local = await new FileRunReader(root).readRun("receipt");
    expect(local.shareable).toBe(false);
    expect(local.projection.steps).toHaveLength(1);
    if (scan?.status === "secret-leak") {
      expect(local.secretScanFailed).toBe(true);
      await expect(
        findingCommand("receipt", { root, step: "read", format: "issue" }, provider, approve)
      ).rejects.toThrow("secret scan");
    }
    if (!scan) {
      expect(findingDraft(local, { step: "read" }, "flow").body).toContain(
        "no passing artifact scan"
      );
      expect(findingDraft(local, { step: "read" }, "issue").body).toContain(
        "no passing artifact scan"
      );
    }
    await expect(findingCommand("receipt", opts, provider, approve)).rejects.toThrow(
      "passing artifact scan"
    );
  }
  expect(approve).not.toHaveBeenCalled();
  expect(provider.openIssue).not.toHaveBeenCalled();
});
it("rejects unsupported, masked and superseded checks and accepts late independent judge failures", async () => {
  const { run } = await fixture();
  const ctx = {
    by: "conductor",
    actor: "visitor",
    step: "read",
    view: "web",
    t: 8,
    seq: 8,
  } as const;
  const check = run.projection.events.find((e) => e.kind === "expect_result")!;
  const { view: _view, ...unqualified } = check.condition;
  run.projection.events.push({
    ...check,
    ...ctx,
    condition: unqualified,
    result: { passed: true, evidence: {} },
  });
  const judge = {
    ...ctx,
    seq: 9,
    kind: "judge_result",
    condition: "Receipt is correct",
    result: { verdict: "failed", reason: "Mismatch", evidence: { source: "deterministic" } },
  } as const;
  run.projection.events.push(judge);
  expect(() => findingDraft(run, { step: "read" }, "flow")).toThrow("Supply the expected");
  const maskedConditions: Condition[] = [
    { type: "db.count", equals: 1 },
    { type: "web.visible", text: "Welcome ***" },
    { type: "web.visible", text: "[URL omitted]" },
    { type: "web.visible", text: "[credentials omitted]" },
    { type: "web.url", matches: "https://redacted.invalid/" },
  ];
  for (const condition of maskedConditions) {
    run.projection.events.push({ ...check, ...ctx, condition });
    expect(() => findingDraft(run, { step: "read" }, "flow")).toThrow("cannot be exported");
    run.projection.events.pop();
  }
  run.projection.steps[0].status = "passed";
  run.projection.events.push({ ...judge, result: { ...judge.result, evidence: {} } });
  expect(parse(findingDraft(run, { step: "read" }, "flow").body).steps[0].judge).toBe(
    judge.condition
  );
});

it("starts in the failing view and records successful keyboard, select and navigation actions", async () => {
  const { run } = await fixture();
  const opened = run.projection.events.find((e) => e.kind === "view_opened")!;
  run.projection.events.unshift({ ...opened, view: "admin", url: "https://fixture.invalid/admin" });
  const action = run.projection.events.find((e) => e.kind === "action")!;
  run.projection.events.splice(
    3,
    0,
    { ...action, view: "admin", target: { layer: "semantic", name: "Private admin" } },
    {
      ...action,
      ok: false,
      args: { ref: "first" },
      target: {
        layer: "semantic",
        name: "Retry",
        crop: "first.png",
        ref: "first",
        point: { x: 32, y: 18 },
      },
    },
    {
      ...action,
      ok: false,
      args: { ref: "expired" },
      target: { layer: "semantic", role: "document", name: "https://fixture.invalid/" },
    },
    { ...action, tool: "web_press", args: { key: "Enter" } },
    { ...action, tool: "web_select", args: { values: ["Blue"] } },
    { ...action, tool: "web_goto", args: { url: "https://fixture.invalid/shop#/cart" } }
  );
  const draft = (format: "flow" | "issue") => findingDraft(run, { step: "read" }, format).body;
  expect(() => draft("flow")).toThrow("multiple views");
  expect(parse(findingDraft(run, { finding: 1 }, "flow").body).steps[0].do).toBe(
    "Read the order receipt"
  );
  const markdown = draft("issue");
  expect(markdown).not.toContain("click https");
  expect(markdown).toContain("\\[admin\\] click Private admin");
  expect(markdown).toContain("\\[web\\] click Retry \\(failed\\)");
  run.projection.events.splice(3, 1);
  const flow = parse(draft("flow"));
  expect(flow.views.web.start).toBe("/order");
  expect(flow.steps[0].do).toBe(
    "click Retry (failed)\npress Receipt Enter\nselect Receipt Blue\nNavigate to /shop using route #/cart\nclick Receipt"
  );
  run.projection.events.splice(4, 0, {
    ...action,
    args: { ref: "retry" },
    target: {
      layer: "semantic",
      name: "Retry",
      crop: "second.png",
      ref: "second",
      point: { x: 32, y: 18 },
    },
  });
  expect(parse(draft("flow")).steps[0].do).not.toContain("(failed)");
});

it("shares only named safe selections and control keys, and masks sensitive values echoed later", async () => {
  const { run } = await fixture();
  const action = run.projection.events.find((e) => e.kind === "action")!;
  const names = [
    "PIN",
    "Passcode",
    "Verification code",
    "OTP",
    "密碼",
    "验证码",
    "驗證碼",
    "",
    undefined,
  ];
  const echoes: string[] = [];
  for (const [i, name] of names.entries()) {
    const target = name !== undefined ? { layer: "semantic" as const, name } : undefined;
    const value = "fixture-fill-" + i,
      option = "fixture-option-" + i;
    echoes.push(value, option);
    run.projection.events.unshift(
      { ...action, tool: "web_fill", args: { value }, target },
      { ...action, tool: "web_select", args: { values: [option] }, target },
      { ...action, tool: "web_press", args: { key: "Escape" }, target }
    );
  }
  for (const key of ["4", "p", "Control+v", "Enter", "Tab", "ArrowDown", "Backspace"])
    run.projection.events.unshift({ ...action, tool: "web_press", args: { key } });
  run.projection.events.unshift({ ...action, tool: "web_fill", args: { value: "normal" } });
  const draft = parse(
    findingDraft(run, { step: "read" }, "flow", { expected: echoes.join(" ") }).body
  );
  const { do: actions, judge } = draft.steps[0];
  expect(judge).not.toMatch(/fixture-(?:fill|option)/);
  expect(actions).not.toMatch(/fixture-option|Escape|press Receipt (?:4|p|Control)/);
  for (const key of ["Enter", "Tab", "ArrowDown", "Backspace"])
    expect(actions).toContain("press Receipt " + key);
  expect(actions).toContain("fill Receipt [supply a test value]");
});

it("masks credentials in every exported free-text assertion and action", async () => {
  const { run } = await fixture();
  const action = run.projection.events.find((e) => e.kind === "action")!;
  run.projection.events.push({
    ...action,
    target: { layer: "semantic", name: "Click Bearer fake-action" },
  });
  const judge = {
    ...action,
    kind: "judge_result",
    condition: "Confirm Bearer fake-judge",
    result: { verdict: "failed", reason: "Missing", evidence: {} },
  } as const;
  run.projection.events.push(judge);
  const step = { step: "read" };
  const fromStep = parse(findingDraft(run, step, "flow").body).steps[0];
  expect(fromStep.do).toContain("click Click [redacted]");
  expect(fromStep.judge).toBe("Confirm [redacted]");
  expect(
    parse(findingDraft(run, step, "flow", { expected: "See Bearer fake-expected" }).body).steps[0]
      .judge
  ).toBe("See [redacted]");
  run.findings[0] = {
    ...run.findings[0]!,
    eventSeqs: [],
    description: "Missing Bearer fake-fallback",
  };
  const fallback = parse(findingDraft(run, { finding: 1 }, "flow").body).steps[0].judge;
  expect(fallback).toContain("Missing [redacted]");
  expect(fallback).not.toContain("fake-fallback");
});

it("masks private key blocks, credential assignments, escaped JSON and relative URL queries", () => {
  const redactor = new SecretRedactor();
  for (const value of [
    "AWS_SECRET_ACCESS_KEY=fake-private",
    "secretKey=fake-private",
    "private_key: fake-private",
    String.raw`{\"token\":\"fake-private\"}`,
    "-----BEGIN RSA PRIVATE KEY-----\nfake-private\n-----END RSA PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----\nfake-private",
  ])
    expect(redactor.shareableText(value)).toContain("[redacted]");
  for (const path of [
    "/callback?code=fake-private",
    "GET /orders?key=fake-private",
    "`/callback?code=fake-private",
    "[/callback?code=fake-private",
    "link:/callback?code=fake-private",
  ])
    expect(redactor.shareableText(path)).toBe(path.split("?")[0]);
  expect(
    redactor.shareableText("-----BEGIN PRIVATE KEY-----\nfake-private\n-----END PRIVATE KEY-----")
  ).not.toContain("fake-private");
});

it("preserves individual finding indexes and imports exploration metadata independently of the reviewer", async () => {
  const { root, run } = await fixture();
  const path = join(root, "runs/receipt/run.json");
  const stored = JSON.parse(await readFile(path, "utf8"));
  const base = {
    ...run.findings[0]!,
    actor: undefined,
    step: undefined,
    reproductionSteps: undefined,
    replay: { from: 2, to: 6, view: "web" },
    fingerprint: "synthetic",
    title: "Receipt Bearer fake-title",
  };
  expect(findingSchema.safeParse({ ...base, replay: { from: 0, to: 10 } }).success).toBe(false);
  expect(findingSchema.safeParse({ ...base, fingerprint: "x".repeat(129) }).success).toBe(false);
  expect(findingSchema.safeParse({ ...base, fingerprint: "x".repeat(128) }).success).toBe(true);
  const categories = [
    "functional",
    "usability",
    "accessibility",
    "performance",
    "content",
    "scope",
    "other",
  ];
  stored.findings = [{ invalid: true }, ...categories.map((category) => ({ ...base, category }))];
  await writeFile(path, JSON.stringify(stored));
  const input = await new FileRunReader(root).readRun("receipt");
  expect(() => findingDraft(input, { finding: 1 }, "issue")).toThrow("invalid metadata");
  for (const [i, category] of categories.entries()) {
    expect(input.findings[i + 1]).toMatchObject({
      category,
      replay: base.replay,
      fingerprint: "synthetic",
    });
    const draft = findingDraft(input, { finding: i + 2 }, "flow");
    expect(draft.title).toBe("Receipt [redacted]");
    const flow = parse(draft.body);
    expect(flow.views.web.start).toBe("/order");
    expect(flow.steps).toEqual([
      {
        actor: "tester",
        do: "click Receipt",
        expect: [{ "web.visible": { view: "web", text: "Order confirmed" } }],
      },
    ]);
  }
  const opened = input.projection.events.find((e) => e.kind === "view_opened")!;
  input.projection.events.unshift({
    ...opened,
    view: "admin",
    url: "https://fixture.invalid/admin",
  });
  const action = input.projection.events.find((e) => e.kind === "action")!;
  input.projection.events.push({ ...action, seq: 8, view: undefined, tool: "step_done" });
  input.findings[1]!.eventSeqs = [3, 8];
  expect(parse(findingDraft(input, { finding: 2 }, "flow").body).views.web.start).toBe("/order");
});

it("keeps typed expected JSON copyable and requires an explicit multi-view replacement", async () => {
  const { run } = await fixture();
  const check = run.projection.events.find((e) => e.kind === "expect_result")!;
  check.condition = { type: "web.visible", text: "Receipt #42 @visitor `total`" };
  const markdown = findingDraft(run, { step: "read" }, "issue").body;
  expect(markdown).toContain(
    '`` {"web.visible":{"view":"web","text":"Receipt #42 @visitor `total`"}} ``'
  );
  run.projection.events.push({ ...check, seq: 8, view: "admin" });
  expect(() => findingDraft(run, { step: "read" }, "flow", { expected: "Visible" })).toThrow(
    "multiple views"
  );
  const reviewed = { reproduce: ["Open receipt"], expected: "Visible" };
  expect(parse(findingDraft(run, { step: "read" }, "flow", reviewed).body).steps[0]).toEqual({
    actor: "tester",
    do: "Open receipt",
    judge: "Visible",
  });
  check.condition = { type: "db.count", equals: 1 };
  run.findings[0]!.expected = "One order exists";
  expect(parse(findingDraft(run, { finding: 1 }, "flow").body).steps[0].judge).toBe(
    "One order exists"
  );
});

it("refuses query navigation and instructions that would change when sanitized", async () => {
  const { run } = await fixture();
  const action = run.projection.events.find((e) => e.kind === "action")!;
  action.tool = "web_goto";
  action.args = { url: "/orders?tab=closed" };
  expect(() => findingDraft(run, { step: "read" }, "flow")).toThrow("private URL parameters");
  expect(() =>
    findingDraft(run, { step: "read" }, "flow", {
      reproduce: ["Open https://fixture.invalid/orders?tab=closed"],
    })
  ).toThrow("altered text");
  expect(
    parse(
      findingDraft(run, { step: "read" }, "flow", { reproduce: ["Open Orders and choose Closed"] })
        .body
    ).steps[0].do
  ).toBe("Open Orders and choose Closed");
});

it("checks the event bytes before preview and all artifact hashes at publication", async () => {
  const { root } = await fixture();
  const provider = { openIssue: vi.fn() },
    approve = vi.fn(async () => true);
  const opts = { root, step: "read", format: "issue" as const, github: "fixture/test" };
  const events = join(root, "runs/receipt/events.ndjson"),
    original = await readFile(events, "utf8");
  await writeFile(events, original.replace("Order confirmed", "Order CONFIRMED"));
  await expect(findingCommand("receipt", opts, provider, approve)).rejects.toThrow(
    "no longer matches"
  );
  expect(approve).not.toHaveBeenCalled();
  await writeFile(events, original);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await expect(
    findingCommand("receipt", opts, provider, async () => {
      await writeFile(join(root, "runs/receipt/report.html"), "modified");
      return true;
    })
  ).rejects.toThrow("no longer matches");
  await rm(join(root, "runs/receipt/report.html"));
  await expect(
    findingCommand("receipt", opts, provider, async () => {
      await new FileRunStore(root).recordArtifactScan("receipt", {
        status: "secret-leak",
        files: {},
        findings: [],
      });
      return true;
    })
  ).rejects.toThrow("changed after preview");
  expect(provider.openIssue).not.toHaveBeenCalled();
});

it("keeps short inferred inputs out of the action without replacing digits in links and checks", async () => {
  const { run } = await fixture();
  run.run.id = "run1";
  const action = run.projection.events.find((e) => e.kind === "action")!;
  const check = run.projection.events.find((e) => e.kind === "expect_result")!;
  check.condition = { type: "web.visible", text: "1 order" };
  for (const [tool, args] of [
    ["web_fill", { value: "1" }],
    ["web_select", { values: ["1"] }],
  ] as const) {
    const evt = { ...action, target: undefined, tool, args: { ...args } as JsonObject };
    run.projection.events.unshift(evt);
    expect(findingDraft(run, { step: "read" }, "issue").body).toContain("runs/run1/report.html");
    const flow = parse(findingDraft(run, { step: "read" }, "flow").body);
    expect(flow.steps[0].expect[0]["web.visible"].text).toBe("1 order");
    expect(flow.steps[0].do).not.toContain("1");
    run.projection.events.shift();
  }
});

it("requires a current findings digest before preview and after approval", async () => {
  const { root } = await fixture();
  const path = join(root, "runs/receipt/run.json");
  const original = await readFile(path, "utf8");
  const provider = { openIssue: vi.fn() },
    approve = vi.fn(async () => true);
  const opts = { root, finding: "1", github: "fixture/test", format: "issue" as const };
  const record = JSON.parse(original);
  delete record.run.metadata.artifactScan.findingsSha256;
  await writeFile(path, JSON.stringify(record));
  await expect(findingCommand("receipt", opts, provider, approve)).rejects.toThrow(
    "Rerun this flow"
  );
  const changed = JSON.parse(original);
  changed.findings[0].description = "Changed after scan";
  await writeFile(path, JSON.stringify(changed));
  await expect(findingCommand("receipt", opts, provider, approve)).rejects.toThrow(
    "Rerun this flow"
  );
  expect(approve).not.toHaveBeenCalled();
  await writeFile(path, original);
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await expect(
    findingCommand("receipt", opts, provider, async () => {
      await writeFile(path, JSON.stringify(changed));
      return true;
    })
  ).rejects.toThrow("Rerun this flow");
  expect(provider.openIssue).not.toHaveBeenCalled();
});

it("preserves distinct and ambiguous clicks and every successful click", async () => {
  const { run } = await fixture();
  const action = run.projection.events.find((e) => e.kind === "action")!;
  const click = (name: string, ref: string | undefined, ok: boolean) => ({
    ...action,
    args: {},
    ok,
    target: { layer: "semantic" as const, name, ref },
  });
  run.projection.events.splice(
    run.projection.events.indexOf(action),
    1,
    click("Delete", "row-a", false),
    click("Delete", "row-b", true),
    click("Delete", "row-b", true),
    click("Archive", "row-b", false),
    click("Delete", "row-b", true),
    click("Confirm", undefined, false),
    click("Confirm", undefined, true),
    click("Retry", "row-a", false),
    click("Retry", "row-a", true)
  );
  expect(parse(findingDraft(run, { step: "read" }, "flow").body).steps[0].do.split("\n")).toEqual([
    "click Delete (failed)",
    "click Delete",
    "click Delete",
    "click Archive (failed)",
    "click Delete",
    "click Confirm (failed)",
    "click Confirm",
    "click Retry",
  ]);
});

it.each([
  ["PIN", ["739"], "739"],
  ["OTP", [..."739182"], "739182"],
] as const)("masks short %s values when the server echoes them", async (name, values, echoed) => {
  const { run } = await fixture();
  const action = run.projection.events.find((e) => e.kind === "action")!;
  run.run.id = "run_9128";
  for (const [i, value] of [...values.entries()].reverse())
    run.projection.events.unshift({
      ...action,
      tool: "web_fill",
      args: { value },
      target: { layer: "semantic", name: name + " field " + i },
    });
  run.projection.events.unshift(
    { ...action, args: { client_secret: "xy" } },
    {
      ...action,
      tool: "web_select",
      args: { values: ["zz"] },
      target: { layer: "semantic", label: "Passcode" },
    }
  );
  run.findings[0]!.description = "Server said " + name + " " + echoed + " is wrong xy zz";
  const draft = findingDraft(run, { finding: 1 }, "issue");
  expect(draft.title).toBe(
    "Server said " + name + " " + "[redacted]" + " is wrong [redacted] [redacted]"
  );
  expect(draft.body).not.toContain(echoed);
  expect(draft.body).toContain("runs/run_9128/report.html");
  expect(draft.body).toContain("finding:run\\_9128:1");
  const known = new SecretRedactor();
  known.add(["finding:run_9128:1"]);
  expect(findingDraft(run, { finding: 1 }, "issue", { redactor: known }).body).not.toContain(
    "finding:run\\_9128:1"
  );
  run.run.id = "run_" + echoed;
  expect(findingDraft(run, { finding: 1 }, "issue").body).toContain("Run link redacted.");
});

it("preserves the closing backtick when removing a URL query", () => {
  for (const base of ["/callback", "https://example.invalid/callback"]) {
    expect(new SecretRedactor().shareableText("`" + base + "?code=private`")).toBe(
      "`" + base + "`"
    );
  }
});
