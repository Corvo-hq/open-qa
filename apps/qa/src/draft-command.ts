import { PiRuntime } from "@corvo/qa-agents";
import { draftTimeout } from "@corvo/qa-engine";
import type { Usage } from "@corvo/qa-engine/protocol";
import { LocalCredentialResolver } from "./adapters/local-credential-resolver";
import { draftIssue } from "./draft-api";
import { captureDraftPages } from "./draft-pages";
export interface DraftCommandOptions {
  issue: string;
  root?: string;
  suite?: string;
  repo?: string;
  model: string;
  screenshots?: boolean;
  timeout?: string;
}
export async function draftCommand(options: DraftCommandOptions): Promise<number> {
  const timeoutMs = draftTimeout(
    options.timeout === undefined ? undefined : Number(options.timeout)
  );
  const resolver = new LocalCredentialResolver();
  const key = process.env.OPENAI_API_KEY;
  if (!key)
    throw new Error(
      "draft requires a team OPENAI_API_KEY supplied by the caller; CLI login is not used"
    );
  let usage: Usage | undefined;
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Draft canceled by SIGINT"));
  const terminate = () => controller.abort(new Error("Draft canceled by SIGTERM"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    const result = await draftIssue(
      {
        ...options,
        timeoutMs,
        signal: controller.signal,
        issue: Number(options.issue),
        root: options.root ?? ".qa",
      },
      {
        runtime: new PiRuntime(),
        onUsage: (value) => {
          usage = value;
        },
        credentials: {
          resolve: (request) =>
            resolver.resolve({
              ...request,
              access: {
                mode: "env",
                env: {
                  OPENAI_API_KEY: key,
                  ...(process.env.OPENAI_BASE_URL
                    ? { OPENAI_BASE_URL: process.env.OPENAI_BASE_URL }
                    : {}),
                },
              },
            }),
        },
        ...(options.screenshots !== false
          ? {
              capture: async (input, config, signal) =>
                config.targets?.local ? captureDraftPages(input, config.targets.local, signal) : [],
            }
          : {}),
      }
    );
    console.log(
      `Draft: ${result.source}\nInput and coverage: ${result.bundle}\nPR review outline: ${result.review}`
    );
    const unmapped = result.coverage.filter((row) => !row.checks.length);
    if (unmapped.length)
      console.log(`Human decision required: ${unmapped.map((row) => row.ac).join(", ")}`);
    return 0;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    if (usage)
      console.log(
        `Draft usage: ${JSON.stringify({ ...usage, ...(usage.costUsd !== undefined ? { costUsd: Number(usage.costUsd.toFixed(6)) } : {}) })}`
      );
  }
}
