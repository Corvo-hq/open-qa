import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, parseFlow, replayTargetOriginHash } from "@corvo/qa-engine";
import { pageToolNames } from "@corvo/qa-engine/protocol";
import { expect, it } from "vitest";
import { FileReplayCache } from "./adapters/file-replay-cache";

const repo = fileURLToPath(new URL("../../../", import.meta.url));

async function execute(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, {
    cwd: repo,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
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
    if (code !== 0) throw new Error(`CLI exited ${code ?? signal}\n${stdout}\n${stderr}`);
    return stdout;
  } finally {
    clearTimeout(deadline);
    clearTimeout(force);
    kill("SIGKILL");
  }
}

it.each(["node", "double-tsx"])(
  "heals through the %s CLI entry",
  async (entry) => {
    const root = await mkdtemp(join(tmpdir(), "qa-pi-entry-"));
    const requests: {
      tools?: { function: { name: string } }[];
      messages: { role: string; content: unknown }[];
    }[] = [];
    const server = createServer(async (req, res) => {
      if (req.url === "/") {
        res.setHeader("content-type", "text/html");
        res.end("<button onclick=\"document.body.innerHTML='Signed in'\">Log in</button>");
        return;
      }
      if (!req.url?.startsWith("/v1/")) {
        res.writeHead(404).end();
        return;
      }
      if (req.headers.authorization !== "Bearer fake-entry-key") {
        res.writeHead(401).end();
        return;
      }
      if (req.url === "/v1/model/info") {
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw);
      requests.push(body);
      let tool: { name: string; arguments: string } | undefined;
      if (requests.length === 1)
        tool = { name: "mcp__qa__view_snapshot", arguments: '{"view":"web"}' };
      if (requests.length === 2) {
        const message = body.messages.findLast(
          (message: { role: string }) => message.role === "tool"
        );
        const content =
          typeof message.content === "string" ? message.content : JSON.stringify(message.content);
        const ref = String(JSON.parse(content).data.text).match(/"Log in".*\[ref=([^\]]+)\]/)?.[1];
        if (!ref) {
          res.writeHead(500).end();
          return;
        }
        tool = { name: "mcp__qa__web_click", arguments: JSON.stringify({ view: "web", ref }) };
      }
      res.writeHead(200, { "content-type": "text/event-stream", "x-litellm-response-cost": "0" });
      res.end(
        `data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 1, model: "fake-cheap", choices: [{ index: 0, delta: tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: tool }] } : { role: "assistant", content: "done" }, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\ndata: [DONE]\n\n`
      );
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture address");
      const origin = `http://127.0.0.1:${address.port}`;
      const flow = parseFlow({
        key: "pi.entry",
        tier: "T1",
        name: "Pi entry",
        story: "Sign in locally",
        record: [],
        actors: { visitor: { views: ["web"], persona: "default" } },
        views: { web: { surface: "web", start: "/" } },
        steps: [
          { id: "login", do: "Click Log in", expect: [{ "web.visible": { text: "Signed in" } }] },
        ],
      });
      await writeFile(join(root, "entry.flow.yaml"), JSON.stringify(flow));
      await writeFile(
        join(root, "config.yaml"),
        JSON.stringify({
          projectId: "pi-entry",
          timeZone: "UTC",
          heal: { runtime: "pi", model: "claude-gateway@fixture" },
          targets: { local: { url: origin, allow: ["127.0.0.1"] } },
        })
      );
      // A stale replay forces the CLI to use heal.runtime without starting a primary agent.
      const plan = compile(flow);
      const step = plan.lanes[0]!.steps[0]!;
      await new FileReplayCache(root).append({
        schemaVersion: 1,
        key: {
          flowKey: flow.key,
          stepHash: step.stepHash,
          targetOriginHash: replayTargetOriginHash(origin),
          actor: "visitor",
          persona: "default",
        },
        runId: "seed",
        step: "login",
        createdAt: 1,
        commands: [
          {
            tool: "web_click",
            args: { view: "web" },
            target: { layer: "semantic", role: "button", name: "Sign in" },
          },
        ],
        postconditions: step.expect,
      });
      const bin = join(root, "bin");
      await writeFile(
        join(root, ".env"),
        `QA_MODEL_AUTH=subscription\nQA_MODEL_PROVIDER=${entry === "node" ? "anthropic" : "openai"}\n`,
        { mode: 0o600 }
      );
      await mkdir(bin);
      await symlink(process.execPath, join(bin, "node"));
      const args = [
        "run",
        root,
        "--root",
        root,
        "--runtime",
        "claude-code",
        "--model-access",
        "env",
        "--retries",
        "0",
        "--accept-estimate",
      ];
      const env = {
        // Root CLI cannot find Pi through PATH; pnpm adds its own bins in the tsx case.
        PATH: bin,
        HOME: root,
        TMPDIR: root,
        COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), ".cache/node/corepack"),
        ANTHROPIC_API_KEY: "fake-unused-primary-key",
        ANTHROPIC_BASE_URL: origin,
        OPENAI_API_KEY: "fake-entry-key",
        OPENAI_BASE_URL: `${origin}/v1`,
        PLAYWRIGHT_BROWSERS_PATH:
          process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), ".cache/ms-playwright"),
      };
      const cli = join(repo, "apps/qa/src/cli.ts");
      const stdout =
        entry === "node"
          ? await execute(process.execPath, [cli, ...args], env)
          : await execute("pnpm", ["--filter", "@corvo/qa", "exec", "tsx", "src/cli.ts", ...args], {
              ...env,
              PATH: `${bin}:${process.env.PATH}`,
            });
      expect(stdout).toContain("passed");
      expect(requests).toHaveLength(3);
      const names = requests[0]!.tools!.map((tool) => tool.function.name);
      expect(names.sort()).toEqual(pageToolNames.map((name) => `mcp__qa__${name}`).sort());
      const runs = await readdir(join(root, "runs"));
      const events = await readFile(join(root, "runs", runs[0]!, "events.ndjson"), "utf8");
      expect(events).toContain('"kind":"heal_result"');
      expect(events).not.toContain("fake-entry-key");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000
);
