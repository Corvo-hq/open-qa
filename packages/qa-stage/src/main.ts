import { ClaudeCodeRuntime, PiRuntime, serveAgentWorker } from "@corvo/qa-agents";
import { loadProviderRegistry } from "@corvo/qa-engine";
import type { StageProvider } from "./providers";
import { z } from "zod";
import { parseArgs } from "node:util";
import { loadStageConfig, loadStageEnvironment } from "./config";
import { startStageServer } from "./server";

const { values } = parseArgs({
  options: { config: { type: "string" }, headed: { type: "boolean" }, agent: { type: "boolean" } },
});
if (values.agent) {
  const raw = process.env.QA_AGENT_CONFIG;
  delete process.env.QA_AGENT_CONFIG;
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => controller.abort());
  try {
    const { runtime, ...start } = z
      .object({ runtime: z.enum(["claude-code", "pi"]).default("claude-code") })
      .passthrough()
      .parse(JSON.parse(raw ?? ""));
    await serveAgentWorker(
      runtime === "pi" ? new PiRuntime() : new ClaudeCodeRuntime(),
      start,
      process.stdin,
      process.stdout,
      controller.signal
    );
  } catch {
    console.error("QA stage agent failed");
    process.exitCode = 2;
  }
} else {
  if (!values.config && !process.env.QA_STAGE_CONFIG) {
    console.error(
      "Usage: qa-stage --config <stage.json> [--headed] | QA_STAGE_CONFIG=<json> qa-stage [--headed]"
    );
    process.exit(2);
  }
  try {
    const config = values.config ? await loadStageConfig(values.config) : loadStageEnvironment();
    delete process.env.QA_STAGE_CONFIG;
    if (values.headed) config.headed = true;
    const modules = process.env.OPEN_QA_PROVIDER_MODULES;
    delete process.env.OPEN_QA_PROVIDER_MODULES;
    const providers = await loadProviderRegistry<StageProvider>(
      config.providers?.some((reference) => reference.provider !== "open-qa") ? (modules ?? "") : ""
    );
    const stage = await startStageServer(config, { providers });
    console.log(`QA stage listening on ${stage.url}`);
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => {
        void stage.close().then(() => process.exit(0));
      });
    }
  } catch {
    delete process.env.QA_STAGE_CONFIG;
    // Provider/parser errors can contain configuration or page values.
    console.error("QA stage failed to start; check configuration and local browser availability");
    process.exit(2);
  }
}
