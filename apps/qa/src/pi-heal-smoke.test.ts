import http from "node:http";
import net from "node:net";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { expect, it, vi } from "vitest";
import { runPiHealTestbed } from "./pi-heal-smoke";

it("rejects an ambient database URL before opening any database connection or creating artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-pi-heal-db-"));
  let connections = 0;
  const database = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => database.listen(0, "127.0.0.1", resolve));
  const address = database.address();
  if (!address || typeof address === "string") throw new Error("Missing fake database address");
  vi.stubEnv("OPENAI_API_KEY", "fake-testbed-only-key");
  vi.stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:9/v1");
  vi.stubEnv("QA_HEAL_DISCORD_CHANNEL_ID", undefined);
  vi.stubEnv(
    "QA_DATABASE_URL",
    `postgresql://fake:fake@127.0.0.1:${address.port}/qa?sslmode=disable`
  );
  try {
    const error = await runPiHealTestbed("fake-cheap", root).catch((error: unknown) => error);
    expect(connections).toBe(0);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty("message", "Unset QA_DATABASE_URL for local acceptance");
    expect(await readdir(root)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => database.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it.each(["priced", "free", "unknown", "budget"] as const)(
  "heals the local renamed button through default Pi with %s gateway prices",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "qa-pi-heal-smoke-"));
    let calls = 0,
      prices = 0;
    const requests: unknown[] = [];
    const gateway = http.createServer(async (req, res) => {
      expect(req.headers.authorization).toBe("Bearer fake-testbed-only-key");
      if (req.url === "/v1/model/info") {
        prices++;
        res.end(
          JSON.stringify({
            data: [
              {
                model_name: "fake-cheap",
                model_info:
                  mode === "unknown"
                    ? { id: "served-deployment" }
                    : {
                        id: "served-deployment",
                        input_cost_per_token: mode === "free" ? 0 : mode === "budget" ? 1 : 0.01,
                        output_cost_per_token: mode === "free" ? 0 : mode === "budget" ? 2 : 0.02,
                        cache_read_input_token_cost:
                          mode === "free" ? 0 : mode === "budget" ? 0.1 : 0.001,
                      },
              },
              {
                model_name: "fake-cheap",
                model_info: {
                  id: "other-deployment",
                  ...(mode === "unknown"
                    ? {
                        input_cost_per_token: 0.01,
                        output_cost_per_token: 0.02,
                        cache_read_input_token_cost: 0.001,
                      }
                    : {}),
                },
              },
            ],
          })
        );
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw);
      requests.push(body);
      calls++;
      let tool: { name: string; arguments: string } | undefined;
      if (calls === 1)
        tool = { name: "mcp__qa__view_snapshot", arguments: JSON.stringify({ view: "web" }) };
      if (calls === 2) {
        const message = body.messages.findLast(
          (message: { role: string }) => message.role === "tool"
        );
        const content =
          typeof message.content === "string" ? message.content : JSON.stringify(message.content);
        const snapshot = JSON.parse(content);
        const text = String(snapshot.data.text);
        const line = text.split("\n").find((line) => line.includes('"Log in"'));
        const ref = line?.match(/\[ref=([^\]]+)\]/)?.[1];
        if (!ref) {
          res.writeHead(500).end();
          return;
        }
        tool = { name: "mcp__qa__web_click", arguments: JSON.stringify({ view: "web", ref }) };
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "x-litellm-model-id": "served-deployment",
        "x-litellm-response-cost-original": "0.0",
        "x-litellm-key-spend": "99",
      });
      res.end(
        `data: ${JSON.stringify({ id: `fake-${calls}`, object: "chat.completion.chunk", created: 1, model: "fake-cheap", choices: [{ index: 0, delta: tool ? { tool_calls: [{ index: 0, id: `tool-${calls}`, type: "function", function: tool }] } : { role: "assistant", content: "done" }, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 3 } } })}\n\ndata: [DONE]\n\n`
      );
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("Missing fake gateway address");
    vi.stubEnv("OPENAI_API_KEY", "fake-testbed-only-key");
    vi.stubEnv("OPENAI_BASE_URL", `http://127.0.0.1:${address.port}/v1`);
    vi.stubEnv("QA_HEAL_DISCORD_CHANNEL_ID", undefined);
    vi.stubEnv("QA_DATABASE_URL", undefined);
    try {
      if (mode === "budget" || mode === "unknown") {
        await expect(runPiHealTestbed("fake-cheap", root)).rejects.toThrow(
          mode === "budget" ? "Pi healing failed" : "Cost unknown"
        );
        const [project] = await readdir(root);
        const runs = join(root, project, "runs");
        const records = await Promise.all(
          (await readdir(runs)).map(async (id) => ({
            id,
            metadata: JSON.parse(await readFile(join(runs, id, "run.json"), "utf8")),
          }))
        );
        const measured = records.find((run) => run.metadata.result.usage.inputTokens > 0)!;
        expect(measured.metadata.result).toMatchObject(
          mode === "budget"
            ? {
                verdict: "error",
                errorReason: "budget",
                usage: { costUsd: 11.3 },
              }
            : { verdict: "passed", usage: { costUnknown: true } }
        );
        expect(prices).toBe(1);
        expect(calls).toBe(mode === "budget" ? 1 : 3);
        const browser = await chromium.launch();
        try {
          const page = await browser.newPage({ offline: true });
          await page.goto(pathToFileURL(join(runs, measured.id, "report.html")).href);
          expect(await page.locator("#metrics").innerText()).toContain(
            mode === "budget" ? "$11.300000" : "Cost unknown"
          );
        } finally {
          await browser.close();
        }
        return;
      }
      const result = await runPiHealTestbed("fake-cheap", root);
      expect(prices).toBe(1);
      expect(calls, JSON.stringify(requests)).toBe(3);
      expect(result.costUsd).toBeCloseTo(mode === "free" ? 0 : 0.339, 10);
      const events = await readFile(
        join(result.root, "runs", result.runId, "events.ndjson"),
        "utf8"
      );
      expect(events).not.toContain("fake-testbed-only-key");
      expect(events).toContain('"kind":"heal_result"');
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ offline: true });
        await page.goto(pathToFileURL(result.report).href);
        expect(await page.locator("#metrics").innerText()).toContain(
          mode === "free" ? "$0.000000" : "$0.339000"
        );
        expect(await page.locator("#heals").textContent()).toContain("Self-heal Passed");
        expect(await page.locator("#heals").textContent()).toContain("Heal runtime: pi");
      } finally {
        await browser.close();
      }
    } finally {
      vi.unstubAllEnvs();
      gateway.closeAllConnections();
      await new Promise<void>((resolve) => gateway.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  // Two full runs and a report check, as in pi-entrypoints.test.ts.
  60_000
);
