#!/usr/bin/env node
import { mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runFixture } from "./run-fixture.mjs";
import { multiViewFixture } from "./multi-view-fixture.mjs";

// Deliberately no config/env loading, runtime, stage, browser or network calls.
async function createDemo() {
  const root = process.argv[2] && resolve(process.argv[2]);
  if (!root) throw new Error("Provide a new demo directory");
  try {
    await mkdir(root); // Exclusive destination: an existing project is never overwritten.
  } catch (cause) {
    throw new Error(
      cause.code === "EEXIST"
        ? "Demo destination already exists. Choose a new directory."
        : `Could not create demo directory: ${cause.message}`,
      { cause }
    );
  }
  try {
    await writeFile(
      join(root, "config.yaml"),
      "# Synthetic demo data; no models were called.\nprojectId: studio-demo\ntimeZone: UTC\n"
    );
    await writeFile(
      join(root, "README.md"),
      "# QA Studio demo\n\nAll runs, model identities, token counts, prices, screenshots and recordings are synthetic. Creating this directory made no model or cloud calls and incurred no usage fees.\n"
    );
    for (const [id, create] of [
      ["demo-single", runFixture],
      ["demo-multi", multiViewFixture],
    ]) {
      const { directory } = await create(root, id);
      const metadata = JSON.parse(await readFile(join(directory, "run.json"), "utf8"));
      metadata.run.flow = `Demo — ${id === "demo-single" ? "Failed checkout · single view" : "Failed delivery · multiple views"}`;
      delete metadata.run.metadata;
      await writeFile(join(directory, "run.json"), JSON.stringify(metadata));
      // Strip the uncommitted safety sentinel used by reader contract tests.
      const log = await readFile(join(directory, "events.ndjson"));
      await writeFile(join(directory, "events.ndjson"), log.subarray(0, metadata.eventIndex.bytes));
    }
    for (const variant of ["passed", "heal-known", "heal-unknown"]) {
      const id = `demo-${variant}`,
        directory = join(root, "runs", id);
      await mkdir(join(directory, "stage/shots"), { recursive: true });
      const unknown = variant === "heal-unknown";
      const rows =
        variant === "passed"
          ? []
          : [
              { kind: "run_phase", phase: "running", runtime: "claude-code", modelAccess: "login" },
              { kind: "step_started", step: "sign-in", actor: "visitor" },
              {
                kind: "usage",
                source: "main",
                billing: "subscription",
                inputTokens: 800,
                outputTokens: 100,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
              {
                kind: "usage",
                source: "heal",
                billing: "metered",
                inputTokens: 1500,
                outputTokens: 180,
                cacheReadTokens: 720,
                cacheWriteTokens: 0,
                costUsd: unknown ? 0.002 : 0.006508,
              },
              ...(unknown
                ? [
                    {
                      kind: "usage",
                      source: "heal",
                      billing: "metered",
                      inputTokens: 450,
                      outputTokens: 60,
                      costUnknown: true,
                    },
                  ]
                : []),
              { kind: "step_finished", step: "sign-in", actor: "visitor", status: "passed" },
              {
                kind: "heal_result",
                step: "sign-in",
                actor: "visitor",
                sourceVersion: 1,
                version: 2,
                mode: "review",
                outcome: "passed",
                cache: "pending",
                runtime: "pi",
                model: "demo-flash-model (synthetic)",
                modelAccess: "env",
                beforeShot: "shots/before.png",
                shot: "shots/after.png",
              },
              { kind: "run_finished", verdict: "passed" },
            ];
      const events = rows.map((e, i) => ({ ...e, by: "conductor", seq: i + 1, t: i * 1000 }));
      const log = events.map((e) => JSON.stringify(e) + "\n").join("");
      const startedAt = 1792978300000 + (variant === "passed" ? 0 : unknown ? 20000 : 10000);
      await writeFile(join(directory, "events.ndjson"), log);
      await writeFile(
        join(directory, "run.json"),
        JSON.stringify({
          run: {
            id,
            flow: `Demo — ${variant === "passed" ? "Passed · no recording" : unknown ? "Self-heal · Cost unknown" : "Self-heal · known cost"}`,
            startedAt,
          },
          eventIndex: {
            bytes: Buffer.byteLength(log),
            count: events.length,
            lastSeq: events.length,
            lastT: events.at(-1)?.t ?? 0,
          },
          result: { verdict: "passed", finishedAt: startedAt + (events.at(-1)?.t ?? 0) },
        })
      );
      if (variant !== "passed")
        for (const side of ["before", "after"])
          await copyFile(
            new URL(`./demo-assets/${side}.png`, import.meta.url),
            join(directory, `stage/shots/${side}.png`)
          );
    }
  } catch (error) {
    try {
      await rm(root, { recursive: true, force: true });
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        `${error.message}; cleanup failed: ${cleanup.message}`
      );
    }
    throw error;
  }
}
try {
  await createDemo();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
