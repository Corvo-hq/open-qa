import { randomUUID } from "node:crypto";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, runFlow, type AgentRuntime } from "@corvo/qa-engine";
import { ScriptedSession } from "@corvo/qa-engine/testing";
import { toolResultSchema } from "@corvo/qa-engine/protocol";
import { z } from "zod";
import { FileRunStore } from "../../src/adapters/file-run-store";
import { loadFlowDocuments } from "../../src/flow-loader";
import { FileHookRunner } from "../../src/hooks/api";
import { HttpStageClient } from "../../src/http-stage-client";
import { LocalHostExecutor } from "../../src/local-host-executor";
import { generateReport } from "../../src/report/generate";
import { startApp } from "./server";

const envelopeSchema = z.object({
  result: z.object({
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  }),
});
function scriptedRuntime(target: string): AgentRuntime {
  return {
    id: "scripted",
    async start({ mcp }) {
      return new ScriptedSession(
        [
          [
            {
              kind: "tool_call",
              id: "synthetic-navigation",
              tool: "web_goto",
              args: { view: "page", url: new URL("/confirmed", target).href },
            },
            { kind: "text", text: "Synthetic visitor reserved a practice seat." },
            { kind: "turn_end", reason: "done" },
          ],
        ],
        async (call, signal) => {
          const response = await fetch(mcp.url, {
            method: "POST",
            signal,
            headers: {
              authorization: `Bearer ${mcp.token}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: call.id,
              method: "tools/call",
              params: { name: call.tool, arguments: call.args },
            }),
          });
          if (!response.ok) throw new Error("Synthetic actor MCP request failed");
          const envelope = envelopeSchema.parse(await response.json());
          const text = envelope.result.content.find((item) => item.type === "text")?.text;
          const result = toolResultSchema.parse(JSON.parse(text ?? "null"));
          if (!result.ok) throw new Error("Synthetic actor action failed");
          return result;
        }
      );
    },
  };
}

export async function runExample(root: string) {
  // Exclusive output prevents a demo from overwriting somebody's project or artifacts.
  await mkdir(root, { mode: 0o700 });
  await cp(new URL("./hooks/", import.meta.url), join(root, "hooks"), { recursive: true });
  for (const file of ["workshop.flow.yaml", "workshop.flow.ts"])
    await cp(new URL(file, import.meta.url), join(root, file));
  await writeFile(join(root, "config.yaml"), "projectId: synthetic-local-web\ntimeZone: UTC\n");
  const app = await startApp();
  try {
    const documents = await loadFlowDocuments(root);
    const results = [];
    for (const document of documents) {
      const result = await runFlow(compile(document.flow), {
        runtime: scriptedRuntime(app.url),
        executor: new LocalHostExecutor({
          page: {
            target: "dev",
            allowedOrigins: [app.url],
            permissions: { visitor: ["web_goto"] },
          },
        }),
        connectStage: (handle) => new HttpStageClient(handle),
        hooks: new FileHookRunner({
          root: fileURLToPath(new URL("./", import.meta.url)),
          hostEnv: {},
        }),
        store: new FileRunStore(root),
        placement: "local-host",
        leases: {
          acquire: async () => {
            throw new Error("This example needs no account leases");
          },
          release: async () => {},
        },
        clock: { now: () => Date.now(), monotonic: () => performance.now() },
        ids: { next: () => randomUUID() },
        target: { url: app.url },
        brief: { qaMd: "Synthetic local workshop. No models, accounts or external services." },
        artifacts: (id) => ({ type: "directory", path: join(root, "runs", id, "stage") }),
        retries: 0,
        stepTimeoutMs: 15000,
      });
      if (result.verdict !== "passed")
        throw new Error(`Synthetic flow ended ${result.verdict}: ${result.runs[0]?.reason}`);
      results.push({ id: result.runId, report: await generateReport(root, result.runId) });
    }
    return results;
  } finally {
    await app.close();
  }
}
