// Explicit operator-only acceptance; normal test/CI commands never import this entry point.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { E2bExecutor } from "./adapters/e2b-executor";
import { createQaE2bClient, e2bConfig } from "./adapters/e2b-client";

async function main() {
  if (!process.argv.includes("--run")) {
    console.log("QA E2B smoke skipped; pass --run to create a real QA sandbox");
    return;
  }
  const config = e2bConfig(process.env);
  const root = await mkdtemp(join(tmpdir(), "qa-e2b-smoke-"));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const executor = new E2bExecutor({
    client: createQaE2bClient(config.apiKey),
    imageTag: config.imageTag,
    projectId: "qa-e2b-smoke",
    batchId: `batch_${randomUUID()}`,
    budgetMs: 120000,
    stage: {
      headed: true,
      page: {
        target: "dev",
        allowedOrigins: ["https://example.com"],
        permissions: { visitor: ["web.*"] },
      },
    },
  });
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]);
    const handle = await executor.provision(
      {
        runId: `run_${randomUUID()}`,
        placement: "e2b",
        actors: ["visitor"],
        views: [{ surface: "desktop" }],
      },
      signal
    );
    try {
      const stage = executor.connectStage(handle);
      await stage.openView(
        { actor: "visitor", view: "web", type: "page", url: "https://example.com" },
        signal
      );
      await stage.recordStart({ views: "all" }, signal);
      const check = await stage.expect(
        {
          actor: "visitor",
          view: "web",
          condition: { type: "web.visible", text: "Example Domain" },
        },
        signal
      );
      if (!check.passed) throw new Error("Smoke page expectation failed");
      const recorded = await stage.recordStop({ views: "all" }, signal);
      if (recorded.format !== "rrweb" || !recorded.recordings.length)
        throw new Error("Smoke recording missing");
      const artifacts = await stage.flushArtifacts(
        { destination: { type: "directory", path: root } },
        signal
      );
      if (!artifacts.artifacts.some((artifact) => artifact.path.startsWith("views/")))
        throw new Error("Smoke rrweb export missing");
      JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
    } finally {
      await handle.asyncDispose();
    }
    console.log("QA E2B smoke passed: desktop, HTTP stage, rrweb export and cleanup");
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await rm(root, { recursive: true, force: true });
  }
}
await main().catch(() => {
  console.error("QA E2B smoke failed; check QA credentials, template readiness and connectivity");
  process.exitCode = 1;
});
