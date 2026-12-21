import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { SecretRedactor } from "@corvo/qa-engine";
import { FileRunReader, findingDraft } from "@corvo/qa-inspect/server";
import { ScriptedRuntime } from "@corvo/qa-engine/testing";
import { FileRunStore } from "./adapters/file-run-store";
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
  return { root, run: await new FileRunReader(root).readRun("receipt") };
}
it("previews sanitized Markdown, sends only on confirmation and leaves PRs local", async () => {
  const { root, run } = await fixture();
  const provider = { openIssue: vi.fn(async () => "https://example.invalid/issue/1") };
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const approve = vi.fn(async () => false);
  const opts = { root, format: "issue" as const, step: "read" };
  await findingCommand("receipt", opts, provider, approve);
  expect(approve).not.toHaveBeenCalled();
  await findingCommand("receipt", { ...opts, github: "fixture/project" }, provider, approve);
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
  expect(findingDraft(run, { finding: 1 }, "flow", { redactor }).body).not.toContain("receipt");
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
    { do: "Read the updated receipt", judge: "A receipt is readable" },
  ]);
});

it("reconstructs legacy findings from recorded actions and keeps unrelated assertions out", async () => {
  const { run } = await fixture();
  const legacy = { ...run.findings[0], reproductionSteps: undefined, eventSeqs: [3] };
  const input = { ...run, findings: [legacy] };
  const flow = parse(findingDraft(input, { finding: 1 }, "flow").body);
  expect(flow.steps).toEqual([
    { do: "click Receipt", judge: expect.stringContaining("Missing receipt") },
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
