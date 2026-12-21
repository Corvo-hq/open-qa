import { constants } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { stringify } from "yaml";
import {
  buildDraftInput,
  assertDraftCredentials,
  draftDiagnostic,
  DRAFT_DIRECTORY,
  isDraftPath,
  compile,
  loadProviderRegistry,
  draftIssueSchema,
  generateDraft,
  parseFlow,
  resolveFlowDefaults,
  SecretRedactor,
  suiteSchema,
  type AgentImage,
  type AgentRuntime,
  type CredentialResolver,
  type DraftInput,
  type DraftIssue,
  type DraftResult,
  type QaConfig,
  type SuiteSpec,
  draftTimeout,
} from "@corvo/qa-engine";
import type { Usage } from "@corvo/qa-engine/protocol";
import { assertDirectory, assertRegularFile, hasCode } from "./adapters/local-files";
import { loadConfig, loadFlowKeys } from "./flow-loader";
import { validateDraftHooks } from "./draft-hooks";
import { lintFlow } from "./flow-lint";
import { parseYamlSource } from "./flow-source";

export interface DraftRequest {
  root: string;
  issue: number;
  /** Existing suite directory relative to root. */
  suite?: string;
  repo?: string;
  model: string;
  signal?: AbortSignal;
  /** Input/model deadline (default 10 minutes); publication gets a separate 30 seconds. */
  timeoutMs?: number;
}
export interface DraftScreenshot {
  url: string;
  image: AgentImage;
  shotMasked?: boolean;
}
export interface DraftDependencies {
  localModel?: boolean;
  onUsage?: (usage: Usage) => void;
  runtime: AgentRuntime;
  credentials: CredentialResolver;
  readIssue?: typeof readGithubIssue;
  capture?: (
    input: DraftInput,
    config: QaConfig,
    signal: AbortSignal
  ) => Promise<DraftScreenshot[]>;
}
const exec = promisify(execFile);
export async function readGithubIssue(
  number: number,
  repo?: string,
  signal?: AbortSignal,
  run: (args: string[], signal?: AbortSignal) => Promise<string> = async (args, signal) => {
    try {
      return (await exec("gh", args, { signal, timeout: 30_000, maxBuffer: 256_000 })).stdout;
    } catch {
      throw new Error("Cannot read issue with gh; check repository access and issue number");
    }
  }
): Promise<DraftIssue> {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid issue number");
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("Repository must be owner/name");
  const args = [
    "issue",
    "view",
    String(number),
    "--json",
    "number,title,body",
    ...(repo ? ["--repo", repo] : []),
  ];
  const issue = draftIssueSchema.parse(JSON.parse(await run(args, signal)));
  if (issue.number !== number) throw new Error("Issue identity does not match request");
  return issue;
}
async function readText(file: string) {
  await assertRegularFile(file);
  if ((await lstat(file)).size > 256_000) throw new Error("Draft input file is too large");
  return readFile(file, "utf8");
}
async function directories(root: string, suite: string) {
  if (isAbsolute(suite) || suite.split(/[\\/]/).includes("..") || isDraftPath(suite))
    throw new Error("Invalid suite directory");
  const path = resolve(root, suite);
  const parts = relative(root, path).split(/[\\/]/).filter(Boolean);
  await assertDirectory(root);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      await assertDirectory(current);
    } catch (error) {
      if (hasCode(error, "ENOENT"))
        throw new Error("Suite directory does not exist; choose an existing suite", {
          cause: error,
        });
      throw error;
    }
  }
  return path;
}
/** Programmatic API. The host supplies runtime and team credential policy; no model provider is constructed here. */
export async function draftIssue(request: DraftRequest, dependencies: DraftDependencies) {
  try {
    return await createDraft(request, dependencies);
  } catch (error) {
    if (hasCode(error, "ENOENT"))
      throw new Error("Draft input is missing; check the QA root, qa.md and suite directory", {
        cause: error,
      });
    const message = draftDiagnostic(error);
    if (error instanceof Error && message === error.message) throw error;
    throw new Error(message, { cause: error });
  }
}
async function createDraft(request: DraftRequest, dependencies: DraftDependencies) {
  if (!request.model.trim()) throw new Error("Draft model is required");
  if (!Number.isSafeInteger(request.issue) || request.issue < 1)
    throw new Error("Invalid issue number");
  const timeoutMs = draftTimeout(request.timeoutMs);
  const signal = AbortSignal.any([
    AbortSignal.timeout(timeoutMs),
    ...(request.signal ? [request.signal] : []),
  ]);
  signal.throwIfAborted();
  const root = resolve(request.root);
  const suite = await directories(root, request.suite ?? ".");
  const qaMarkdown = await readText(join(root, "qa.md"));
  const providers = await loadProviderRegistry();
  const config = await loadConfig(root, providers);
  let defaults: SuiteSpec = {};
  for (let directory = suite; ; directory = dirname(directory)) {
    try {
      defaults = suiteSchema.parse(
        parseYamlSource(
          join(directory, "_suite.yaml"),
          await readText(join(directory, "_suite.yaml"))
        ).value
      );
      break;
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
    if (directory === root) break;
  }
  // Only suite-authored hooks may be inherited; global config hooks need an explicit suite declaration.
  for (const phase of ["setup", "teardown"] as const) {
    if (config.defaults?.[phase]?.length && defaults[phase] === undefined)
      throw new Error(`Draft ${phase} hooks must be declared in the suite`);
  }
  await validateDraftHooks(root, defaults);
  const key = `issue-${request.issue}`;
  await assertAvailable(root, suite, key);
  const issue = await (dependencies.readIssue ?? readGithubIssue)(
    request.issue,
    request.repo,
    signal
  );
  if (issue.number !== request.issue) throw new Error("Issue identity does not match request");
  const rawInput = buildDraftInput(issue, qaMarkdown);
  const access = await dependencies.credentials.resolve({
    runtime: dependencies.runtime.id,
    actor: "draft",
    purpose: "draft",
  });
  assertDraftCredentials(access, dependencies.localModel ? dependencies.runtime.id : undefined);
  const redactor = new SecretRedactor();
  if (access.mode === "env")
    redactor.add(
      Object.entries(access.env)
        .filter(([key]) => /KEY|TOKEN|SECRET|PASSWORD/.test(key))
        .map(([, value]) => value)
    );
  const input = redactor.json(rawInput);
  const screenshots = dependencies.capture ? await dependencies.capture(input, config, signal) : [];
  if (
    screenshots.length > 3 ||
    screenshots.some(({ image }) => image.mimeType !== "image/jpeg" || image.data.length > 180_000)
  )
    throw new Error("Invalid draft screenshots");
  const effectiveDefaults = suiteSchema.parse(resolveFlowDefaults({}, config, defaults));
  const result = await generateDraft(input, {
    runtime: dependencies.runtime,
    localModel: dependencies.localModel,
    credentials: { resolve: async () => access },
    model: request.model,
    screenshotMasking: screenshots.map((item) => item.shotMasked === true),
    images: screenshots.map((item) => item.image),
    timeoutMs,
    requiresBudget:
      effectiveDefaults.tier === "T1" &&
      !effectiveDefaults.budget?.actions &&
      !effectiveDefaults.budget?.minutes,
    onUsage: dependencies.onUsage,
    trustedHooks: { setup: defaults.setup, teardown: defaults.teardown },
    signal,
    validate(yaml) {
      const source = parseYamlSource("draft.flow.yaml", yaml).value;
      if (!source || typeof source !== "object" || Array.isArray(source))
        throw new Error("Expected a flow object");
      if (
        ["setup", "teardown", "run", "modelSettings"].some((field) => Object.hasOwn(source, field))
      )
        throw new Error("Model-authored hooks and run are not allowed in drafts");
      const flow = parseFlow(
        { ...source, key, status: "draft", prod: "never" },
        config,
        defaults,
        providers
      );
      compile(flow, undefined, { providers });
      const warnings = lintFlow(flow);
      if (warnings.length)
        throw new Error(
          warnings.map((warning) => `${warning.rule}: ${warning.message}`).join("\n")
        );
      return flow;
    },
  });
  const publicationSignal = AbortSignal.any([
    AbortSignal.timeout(30_000),
    ...(request.signal ? [request.signal] : []),
  ]);
  publicationSignal.throwIfAborted();
  // Lock the root directory inode: no lock artifact, and process exit releases it.
  const lock = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("flock", ["-x", "3"], {
        stdio: ["ignore", "ignore", "ignore", lock.fd],
        signal: publicationSignal,
      });
      child.once("error", () =>
        reject(
          publicationSignal.aborted
            ? new Error("Draft publication was canceled or timed out")
            : new Error("Draft publication requires the flock utility")
        )
      );
      child.once("close", (code) =>
        code === 0 ? resolve() : reject(new Error("Could not lock draft publication"))
      );
    });
    publicationSignal.throwIfAborted();
    await assertAvailable(root, suite, key);
    publicationSignal.throwIfAborted();
    const directory = join(suite, DRAFT_DIRECTORY);
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
    await assertDirectory(directory);
    const files = [
      [
        `${key}.draft.json`,
        JSON.stringify(
          {
            input,
            screenshots,
            plan: result.plan,
            coverage: result.coverage,
            attempts: result.attempts,
            plannerAttempts: result.plannerAttempts,
            usage: result.usage,
          },
          null,
          2
        ) + "\n",
      ],
      [`${key}.review.md`, draftReview(input, result)],
      [
        `${key}.flow.yaml`,
        stringify({
          ...(parseYamlSource("draft.flow.yaml", result.yaml).value as object),
          key,
          status: "draft",
          prod: "never",
        }),
      ],
    ] as const;
    const published: string[] = [];
    const temporaries = new Set<string>();
    try {
      for (const [name, content] of files) {
        const file = join(directory, name);
        const temporary = join(directory, `.draft-${randomUUID()}`);
        publicationSignal.throwIfAborted();
        const handle = await open(temporary, "wx", 0o600);
        temporaries.add(temporary);
        try {
          await handle.writeFile(content, { signal: publicationSignal });
        } finally {
          await handle.close();
        }
        publicationSignal.throwIfAborted();
        // Hard-link publication is atomic and exclusive: never overwrite a reviewed draft.
        await link(temporary, file);
        published.push(file);
        await unlink(temporary);
        temporaries.delete(temporary);
      }
      publicationSignal.throwIfAborted();
    } catch (error) {
      // Attempt every removal, preserving the triggering error even if cleanup also fails.
      await Promise.allSettled(
        [...published.reverse(), ...temporaries].map((file) => unlink(file))
      );
      // File writes can wrap the signal reason in a generic AbortError (notably on Node 22).
      if (
        hasCode(error, "ABORT_ERR") &&
        publicationSignal.aborted &&
        publicationSignal.reason instanceof Error
      )
        throw new Error(publicationSignal.reason.message, { cause: error });
      if (hasCode(error, "EEXIST"))
        // eslint-disable-next-line preserve-caught-error -- Do not expose temporary paths in the CLI diagnostic.
        throw new Error(
          "Draft artifacts already exist; review the existing draft before regenerating"
        );
      throw error;
    }
    return {
      key,
      status: "draft" as const,
      source: relative(root, join(directory, files[2][0])),
      bundle: relative(root, join(directory, files[0][0])),
      review: relative(root, join(directory, files[1][0])),
      ...result,
    };
  } finally {
    await lock.close();
  }
}
async function assertAvailable(root: string, suite: string, key: string) {
  const directory = join(suite, DRAFT_DIRECTORY);
  try {
    await assertDirectory(directory);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  let nestedDefaults = false;
  try {
    await lstat(join(directory, "_suite.yaml"));
    nestedDefaults = true;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  if (nestedDefaults)
    throw new Error(
      "Drafts cannot contain drafts/_suite.yaml; move its settings to the parent suite before drafting"
    );
  for (const suffix of ["draft.json", "review.md", "flow.yaml"]) {
    try {
      await lstat(join(directory, `${key}.${suffix}`));
    } catch (error) {
      if (hasCode(error, "ENOENT")) continue;
      throw error;
    }
    throw new Error("Draft artifacts already exist; review the existing draft before regenerating");
  }
  const previous = (await loadFlowKeys(root)).get(key);
  if (previous)
    throw new Error(
      `Flow key ${key} already exists at ${relative(root, previous)}; review it before regenerating`
    );
}
function draftReview(input: DraftInput, result: DraftResult) {
  const cell = (text: string) =>
    text
      .replace(/([\\`*_[\]{}()!|])/g, "\\$1")
      .replaceAll("<", "&lt;")
      .replace(/\r?\n/g, "<br>");
  return `# Draft: ${cell(input.issue.title)}\n\nIssue #${input.issue.number}. Human review required; this draft is excluded from suite runs.\n\n## Journeys\n\n${result.plan.journeys.map((journey) => `- ${cell(journey.actor)} wants ${cell(journey.goal)}; success: ${cell(journey.success)} (${journey.ac.join(", ")}).`).join("\n")}\n\n## AC coverage\n\n| AC | Requirement | Checks / human decision |\n| --- | --- | --- |\n${result.coverage.map((row) => `| ${row.ac} | ${cell(input.acceptanceCriteria.find((ac) => ac.id === row.ac)!.text)} | ${row.checks.length ? row.checks.map((check) => `${cell(check.step)}.${check.kind}${check.index === undefined ? "" : `[${check.index}]`}`).join(", ") : `UNMAPPED: ${cell(row.reason!)}`} |`).join("\n")}\n`;
}

export { findingCommand, githubProvider, type IssueProvider } from "./finding-command";
