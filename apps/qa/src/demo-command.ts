import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { generateReport } from "./report/generate";

export async function demoCommand(directory: string) {
  const root = resolve(directory);
  try {
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(import.meta.resolve("@corvo/qa-studio/demo")), root],
      {
        env: { PATH: process.env.PATH },
      }
    );
  } catch (cause) {
    const stderr =
      cause && typeof cause === "object" && "stderr" in cause && typeof cause.stderr === "string"
        ? cause.stderr.trim()
        : "";
    throw new Error(
      `Could not create demo data: ${stderr || (cause instanceof Error ? cause.message : String(cause))}`,
      { cause }
    );
  }
  // The child owns cleanup until creation succeeds. Never delete a rejected destination.
  try {
    for (const id of [
      "demo-passed",
      "demo-single",
      "demo-multi",
      "demo-heal-known",
      "demo-heal-unknown",
    ])
      await generateReport(root, id);
  } catch (error) {
    try {
      await rm(root, { recursive: true, force: true });
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Demo report generation and cleanup failed", {
        cause: cleanup,
      });
    }
    throw error;
  }
  console.log(
    `Created synthetic demo data at ${root}. No models or cloud services were called.\nOpen with: pnpm qa studio --root ${JSON.stringify(root)}`
  );
}
