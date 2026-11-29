import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { checkFlows } from "./flow-check";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const plan = {
  journeys: [
    { actor: "Visitor", goal: "View sessions", success: "Welcome is visible", ac: ["AC1"] },
  ],
};
const generated = {
  yaml: JSON.stringify({
    key: "ignored",
    name: "Schedule",
    story: "A visitor views upcoming sessions on the schedule.",
    actors: { visitor: { kind: "user", views: ["page"] } },
    views: { page: { surface: "web", owner: "visitor", start: "/" } },
    steps: [
      {
        id: "schedule",
        actor: "visitor",
        do: "View the schedule",
        expect: [{ "web.visible": { text: "Welcome" } }],
      },
    ],
  }),
  coverage: [{ ac: "AC1", checks: [{ step: "schedule", kind: "expect", index: 0 }] }],
};

async function execute(
  args: string[],
  env: NodeJS.ProcessEnv,
  cancellation?: string,
  expectedError?: string
) {
  const child = spawn("pnpm", args, {
    cwd: repo,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (data) => {
    stdout += String(data);
  });
  child.stderr.on("data", (data) => {
    stderr += String(data);
  });
  const kill = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  const deadline = setTimeout(() => kill("SIGTERM"), 45_000);
  const force = setTimeout(() => kill("SIGKILL"), 48_000);
  try {
    const [code, signal] = await once(child, "close");
    if (cancellation) {
      expect(code).not.toBe(0);
      expect(stderr).toContain(`Draft canceled by ${cancellation}`);
    } else if (expectedError) {
      expect(code, `${stdout}\n${stderr}`).toBe(2);
      expect(stderr).toContain(expectedError);
    } else if (code !== 0)
      throw new Error(`Draft CLI exited ${code ?? signal}\n${stdout}\n${stderr}`);
    return stdout;
  } finally {
    clearTimeout(deadline);
    clearTimeout(force);
    kill("SIGKILL");
  }
}

it.each([
  "root",
  "workspace",
  "smoke",
  "SIGINT",
  "SIGTERM",
  "unmapped-placeholder",
  "unmapped-empty",
  "partial",
])(
  "drafts through the %s entry with native Pi, fake gh and a loopback provider",
  async (entry) => {
    const root = await mkdtemp(join(tmpdir(), "qa-draft-entry-"));
    const requests: { tools?: unknown[]; messages: unknown[] }[] = [];
    const unmapped = entry.startsWith("unmapped-");
    const coverage = [
      ...(unmapped
        ? [{ ac: "AC1", checks: [], reason: "No schedule page is documented" }]
        : generated.coverage),
      ...(unmapped || entry === "partial"
        ? [{ ac: "AC2", checks: [], reason: "Requires a CLI test" }]
        : []),
    ];
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer fake-draft-key") {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/v1/model/info") {
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      requests.push(JSON.parse(raw));
      const content = JSON.stringify(
        requests.length === 1
          ? plan
          : { ...generated, yaml: entry === "unmapped-empty" ? "" : generated.yaml, coverage }
      );
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "x-litellm-response-cost": "0.01",
      });
      res.end(
        `data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 1, model: "fake-draft", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\ndata: [DONE]\n\n`
      );
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fake provider address");
      const bin = join(root, "bin");
      const qa = join(root, "qa");
      await mkdir(bin);
      await mkdir(qa);
      await symlink(process.execPath, join(bin, "node"));
      const issue = {
        number: 42,
        title: "Class schedule",
        body:
          "## Acceptance criteria (AC)\n- Class schedule: shows upcoming sessions" +
          (unmapped || entry === "partial" ? "\n- CLI exits successfully" : ""),
      };
      const calls = join(root, "gh-calls.json");
      await writeFile(
        join(bin, "gh"),
        `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)));\nconsole.log(${JSON.stringify(JSON.stringify(issue))});\n`,
        { mode: 0o700 }
      );
      await writeFile(
        join(qa, "qa.md"),
        "# Product\nVisitors view upcoming sessions on the schedule."
      );
      const options = [
        "--root",
        qa,
        "--issue",
        "42",
        "--model",
        "fake-draft",
        "--repo",
        "fixture/repo",
        "--no-screenshots",
        "--timeout",
        "30000",
      ];
      const cancellation = entry === "SIGINT" || entry === "SIGTERM" ? entry : undefined;
      const preload = join(root, "cancel-after-link.mjs");
      if (cancellation)
        await writeFile(
          preload,
          `
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        const link = fs.link;
        fs.link = async (...args) => {
          await link(...args);
          if (String(args[1]).endsWith('issue-42.draft.json')) {
            process.kill(process.pid, '${cancellation}');
            await new Promise(resolve => setImmediate(resolve));
          }
        };
        syncBuiltinESMExports();
      `
        );
      const args =
        entry === "root" || cancellation || unmapped || entry === "partial"
          ? ["qa", "draft", ...options]
          : [
              "--filter",
              "@corvo/qa",
              ...(entry === "workspace" ? ["qa", "draft"] : ["smoke:draft"]),
              ...options,
            ];
      const stdout = await execute(
        args,
        {
          ...(cancellation ? { NODE_OPTIONS: `--import=${preload}` } : {}),
          PATH: `${bin}:${process.env.PATH}`,
          HOME: root,
          TMPDIR: root,
          COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), ".cache/node/corepack"),
          OPENAI_API_KEY: "fake-draft-key",
          OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
          ...(entry === "smoke" ? { QA_DRAFT_SMOKE: "1" } : {}),
        },
        cancellation,
        unmapped
          ? "No acceptance criteria are covered; draft not published. Unmapped: AC1: No schedule page is documented; AC2: Requires a CLI test"
          : undefined
      );
      if (unmapped) {
        expect(requests).toHaveLength(2);
        expect(await readdir(qa)).toEqual(["qa.md"]);
        expect(stdout).not.toContain("Draft: ");
        expect(stdout).toContain("Draft usage:");
        return;
      }
      if (cancellation) {
        expect(await readdir(join(qa, "drafts"))).toEqual([]);
        expect(stdout).toContain("Draft usage:");
        return;
      }
      expect(stdout).toContain("Draft: drafts/issue-42.flow.yaml");
      expect(stdout).toContain("Draft usage:");
      expect(stdout).not.toContain("fake-draft-key");
      expect(JSON.parse(await readFile(calls, "utf8"))).toEqual([
        "issue",
        "view",
        "42",
        "--json",
        "number,title,body",
        "--repo",
        "fixture/repo",
      ]);
      expect(requests).toHaveLength(2);
      expect(requests.every((request) => !request.tools?.length)).toBe(true);
      expect(await readdir(join(qa, "drafts"))).toEqual([
        "issue-42.draft.json",
        "issue-42.flow.yaml",
        "issue-42.review.md",
      ]);
      expect(
        await checkFlows(join(qa, "drafts/issue-42.flow.yaml"), {
          root: qa,
          lint: true,
          strict: true,
        })
      ).toMatchObject({ failed: false });
      const bundle = JSON.parse(await readFile(join(qa, "drafts/issue-42.draft.json"), "utf8"));
      expect(bundle.usage).toMatchObject({ inputTokens: 10, outputTokens: 4, costUsd: 0.02 });
      expect(bundle.coverage).toEqual(coverage);
      if (entry === "partial") expect(stdout).toContain("Human decision required: AC2");
      expect(bundle.input.acceptanceCriteria).toEqual([
        { id: "AC1", text: "Class schedule: shows upcoming sessions" },
        ...(entry === "partial" ? [{ id: "AC2", text: "CLI exits successfully" }] : []),
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000
);
