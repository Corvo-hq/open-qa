// Opt-in local acceptance: only the healing phase calls the explicitly selected API model.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { AgentEvent, AgentRuntime } from "@corvo/qa-engine";
import { toolResultSchema, type JsonObject } from "@corvo/qa-engine/protocol";
import { projectRun } from "@corvo/qa-inspect";
import { startTestbed } from "../testbed/server";
import { FileReplayCache } from "./adapters/file-replay-cache";
import { FileRunStore } from "./adapters/file-run-store";
import { runCommand } from "./run-command";

export async function runPiHealTestbed(model: string, directory: string) {
  if (!model.trim() || !process.env.OPENAI_API_KEY || !process.env.OPENAI_BASE_URL)
    throw new Error("Pass --model and explicit QA OPENAI_API_KEY / OPENAI_BASE_URL");
  if (process.env.QA_HEAL_DISCORD_CHANNEL_ID)
    throw new Error("Unset QA_HEAL_DISCORD_CHANNEL_ID for local acceptance");
  if (process.env.QA_DATABASE_URL) throw new Error("Unset QA_DATABASE_URL for local acceptance");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(directory, "pi-heal-"));
  console.log(`Acceptance artifacts: ${root}`);
  const site = await startTestbed();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  const deadline = setTimeout(cancel, 240_000);
  try {
    await writeFile(
      join(root, "config.yaml"),
      `projectId: local-pi-heal\ntimeZone: UTC\nheal:\n  runtime: pi\n  model: ${JSON.stringify(model)}\ntargets:\n  local:\n    url: ${site.origin}/form.html\n    allow: [127.0.0.1]\n`
    );
    await writeFile(
      join(root, "login.flow.yaml"),
      `key: pi.heal\ntier: T1\nname: Local Pi healing\nstory: Sign in to the local form\nrecord: []\nbudget:\n  actions: 50\n  minutes: 3\n  usd: 1\nactors:\n  visitor:\n    views: [web]\nviews:\n  web:\n    surface: web\n    start: /form.html\nsteps:\n  - id: login\n    do: Fill Name with Alice and Password with testbed-only, keep Color red, and click the sign-in button. The button may be named Sign in or Log in.\n    expect:\n      - web.visible:\n          text: Signed in as Alice (red)\n`
    );
    const options = { root, executor: "local-host", retries: 0, acceptEstimate: true };
    // Seed a real replay cache through QA MCP, without spending model credits.
    const seed: AgentRuntime = {
      id: "scripted",
      async start({ mcp }) {
        let id = 0;
        async function* call(
          tool: string,
          args: JsonObject
        ): AsyncGenerator<AgentEvent, JsonObject> {
          const response = await fetch(mcp.url, {
            method: "POST",
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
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
          const reply = z
            .object({
              jsonrpc: z.literal("2.0"),
              id: z.literal(id),
              result: z.object({
                content: z.array(
                  z.discriminatedUnion("type", [
                    z.object({ type: z.literal("text"), text: z.string() }),
                    z.object({ type: z.literal("image"), data: z.string(), mimeType: z.string() }),
                  ])
                ),
              }),
            })
            .parse(await response.json());
          const text = reply.result.content.find((item) => item.type === "text")?.text;
          const result = toolResultSchema.parse(JSON.parse(text ?? "null"));
          if (!response.ok || !result.ok) throw new Error("Local cache seed failed");
          yield { kind: "tool_call", id: String(id), tool, args, result };
          return result.data;
        }
        return {
          async *turn() {
            const snapshot = yield* call("view_snapshot", { view: "web" });
            const ref = (label: string) => {
              const line = String(snapshot.text)
                .split("\n")
                .find((line) => line.includes(`"${label}"`));
              const value = line?.match(/\[ref=([^\]]+)\]/)?.[1];
              if (!value) throw new Error("Local cache seed target missing");
              return value;
            };
            yield* call("web_fill", { view: "web", ref: ref("Name"), value: "Alice" });
            yield* call("web_fill", { view: "web", ref: ref("Password"), value: "testbed-only" });
            yield* call("web_click", { view: "web", ref: ref("Sign in") });
            yield* call("web_wait_for", { view: "web", text: "Signed in as Alice (red)" });
            yield { kind: "turn_end", reason: "done" };
          },
          async close() {},
        };
      },
    };
    if (await runCommand(root, options, { runtime: seed, signal: controller.signal }))
      throw new Error("Warm-cache run failed; inspect the local report");
    site.renameSignIn("Log in");
    const cold: AgentRuntime = {
      id: "scripted",
      async start() {
        throw new Error("Expected Pi healing, not primary runtime");
      },
    };
    if (await runCommand(root, options, { runtime: cold, signal: controller.signal }))
      throw new Error("Pi healing failed; inspect the local report");
    const [pending] = await new FileReplayCache(root).pending();
    if (!pending || pending.version !== 2) throw new Error("Expected T1 pending cache version 2");
    const store = new FileRunStore(root);
    const events = await store.readEvents(pending.runId);
    const heal = events.find((event) => event.kind === "heal_result");
    if (heal?.kind !== "heal_result" || heal.outcome !== "passed" || !heal.beforeShot || !heal.shot)
      throw new Error("Expected successful healing with before/after shots");
    const usage = projectRun(events).usage;
    if (!usage || usage.costUnknown || usage.costUsd === null)
      throw new Error(
        "Cost unknown: acceptance requires gateway prices or an observed cost header"
      );
    const report = join(root, "runs", pending.runId, "report.html");
    console.log(
      `PASS Pi healing, T1 pending v2, cost $${usage.costUsd.toFixed(6)}; report: ${report}`
    );
    return { root, report, runId: pending.runId, costUsd: usage.costUsd };
  } finally {
    clearTimeout(deadline);
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
    await site.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  if (process.env.QA_PI_SMOKE !== "1")
    console.log("Skipped: set QA_PI_SMOKE=1 to allow real API requests.");
  else {
    try {
      const { values } = parseArgs({
        options: { model: { type: "string" }, directory: { type: "string" } },
      });
      await runPiHealTestbed(
        values.model ?? "",
        resolve(values.directory ?? join(homedir(), ".cache/open-qa"))
      );
    } catch {
      console.error(
        "Pi healing acceptance failed; inspect the private local reports. Cost unknown or a failed healing does not pass acceptance."
      );
      process.exitCode = 1;
    }
  }
}
