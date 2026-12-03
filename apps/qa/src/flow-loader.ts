import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  createFlowSchema,
  flowAcceptance,
  loadProviderRegistry,
  type ProviderRegistry,
  resolveFlowDefaults,
  qaConfigSchema,
  suiteSchema,
  type FlowSpec,
  type DefinitionRevision,
} from "@corvo/qa-engine";
import { coversSchema, type AcceptanceSnapshot } from "@corvo/qa-engine/protocol";
import { DEFAULT_PROGRAM_MINUTES, runProgram } from "./program-runner.ts";
import {
  parseTypeScriptSource,
  parseYamlSource,
  sourceError,
  type FieldPath,
  type FlowSource,
  type ValidationIssue,
} from "./flow-source.ts";

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
async function rejectSymlinks(root: string, file: string): Promise<void> {
  const paths = [file];
  while (paths.at(-1) !== root) paths.push(dirname(paths.at(-1)!));
  // Check parents too: lstat on the leaf alone follows a linked directory.
  for (const path of paths.reverse()) {
    if ((await lstat(path)).isSymbolicLink())
      throw new Error(`${file}:1:1 $: symlinks are not supported`);
  }
}
type RevisionSource = FlowSource & { content: string; revision: DefinitionRevision };
async function readSourceContent(file: string, root: string): Promise<string> {
  await rejectSymlinks(root, file);
  return readFile(file, "utf8");
}
function parseSource(file: string, content: string): FlowSource {
  return file.endsWith(".flow.ts")
    ? parseTypeScriptSource(file, content)
    : parseYamlSource(file, content);
}
async function readSource(file: string, root: string): Promise<RevisionSource> {
  const content = await readSourceContent(file, root);
  return {
    ...parseSource(file, content),
    content,
    revision: {
      source: relative(root, file),
      sha256: createHash("sha256").update(content).digest("hex"),
    },
  };
}
async function optionalSource(file: string, root: string): Promise<RevisionSource | undefined> {
  try {
    return await readSource(file, root);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}
interface Schema<T> {
  safeParse(
    input: unknown
  ): { success: true; data: T } | { success: false; error: { issues: ValidationIssue[] } };
}
function validate<T>(schema: Schema<T>, source: FlowSource): T {
  const result = schema.safeParse(source.value);
  if (!result.success)
    throw new Error(
      result.error.issues.map((issue) => sourceError(source, issue).message).join("\n")
    );
  return result.data;
}
function owns(value: unknown, path: FieldPath): boolean {
  for (const key of path) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return false;
    value = Reflect.get(value, key);
  }
  return true;
}
function inside(root: string, file: string): boolean {
  const path = relative(root, file);
  return (
    path !== ".." &&
    !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    !isAbsolute(path)
  );
}
export function findQaRoot(file: string): string {
  let directory = resolve(file);
  while (dirname(directory) !== directory) {
    if (basename(directory) === ".qa") return directory;
    directory = dirname(directory);
  }
  throw new Error(
    `cannot find a .qa directory for ${file}; use --root to specify the configuration directory`
  );
}

export interface LoadedFlow {
  flow: FlowSpec;
  programSource?: string;
  providers?: ProviderRegistry;
  definitions: {
    flow: DefinitionRevision;
    suite: DefinitionRevision | null;
    config: DefinitionRevision | null;
  };
  diagnostic(issue: ValidationIssue, rule: string): string;
}

export async function loadFlow(file: string, qaRoot = findQaRoot(file)): Promise<FlowSpec> {
  return (await loadFlowDocument(file, qaRoot)).flow;
}

export async function loadFlowDocument(
  file: string,
  qaRoot = findQaRoot(file),
  registry?: ProviderRegistry
): Promise<LoadedFlow> {
  return loadDocument(file, qaRoot, registry, new Map());
}

async function loadDocument(
  file: string,
  qaRoot: string,
  registry: ProviderRegistry | undefined,
  inventories: Map<string, AcceptanceSnapshot["flows"]>
): Promise<LoadedFlow> {
  file = resolve(file);
  qaRoot = resolve(qaRoot);
  if (!inside(qaRoot, file)) throw new Error(`${file}:1:1 $: flow must be inside ${qaRoot}`);
  if (!/\.flow\.(yaml|ts)$/.test(file))
    throw new Error(`${file}:1:1 $: only *.flow.yaml and *.flow.ts are supported`);
  const configSource = await optionalSource(join(qaRoot, "config.yaml"), qaRoot);
  const providers = registry ?? (await loadProviderRegistry());
  const config = configSource ? validateConfig(configSource, providers) : {};
  let suiteSource: RevisionSource | undefined;
  for (let directory = dirname(file); inside(qaRoot, directory); directory = dirname(directory)) {
    suiteSource = await optionalSource(join(directory, "_suite.yaml"), qaRoot);
    if (suiteSource || directory === qaRoot) break;
  }
  const suite = suiteSource ? validate(suiteSchema, suiteSource) : {};
  const flowSource = await readSource(file, qaRoot);
  const result = createFlowSchema(providers, suite.acceptance ?? []).safeParse(
    resolveFlowDefaults(flowSource.value, config, suite)
  );
  function diagnostic(issue: ValidationIssue, rule?: string): string {
    const path = issue.path.filter((key): key is string | number => typeof key !== "symbol");
    const lookup = issue.keys?.length ? [...path, issue.keys[0]] : path;
    let source = flowSource;
    let prefix: FieldPath = [];
    // Resolve leaf ownership before ancestors so merged sibling defaults keep their source.
    for (let length = lookup.length; length > 0; length--) {
      const ancestor = lookup.slice(0, length);
      if (owns(flowSource.value, ancestor)) break;
      if (suiteSource && owns(suiteSource.value, ancestor)) {
        source = suiteSource;
        break;
      }
      if (configSource && owns(config.defaults, ancestor)) {
        source = configSource;
        prefix = ["defaults"];
        break;
      }
    }
    const message = sourceError(source, issue, prefix).message;
    return rule ? message.replace(/(:\d+:\d+) /, `$1 ${rule} `) : message;
  }
  if (!result.success)
    throw new Error(result.error.issues.map((issue) => diagnostic(issue)).join("\n"));
  const flow: FlowSpec = result.data;
  if (suiteSource && suite.acceptance) {
    const { source, sha256 } = suiteSource.revision;
    let flows = inventories.get(source);
    if (!flows) {
      flows = await coveringFlows(qaRoot, dirname(join(qaRoot, source)));
      inventories.set(source, flows);
    }
    flow[flowAcceptance] = { source, revision: sha256, criteria: suite.acceptance, flows };
  }
  if (flow.run) {
    flow.budget = { ...flow.budget, minutes: flow.budget?.minutes ?? DEFAULT_PROGRAM_MINUTES };
    const timeoutMs = flow.budget.minutes! * 60_000;
    flow.run = (context) => runProgram(flowSource.content, context, timeoutMs);
  }
  return {
    flow,
    providers,
    ...(flow.run ? { programSource: flowSource.content } : {}),
    diagnostic,
    definitions: {
      flow: flowSource.revision,
      suite: suiteSource?.revision ?? null,
      config: configSource?.revision ?? null,
    },
  };
}

export async function loadFlows(qaRoot: string, directory = qaRoot): Promise<FlowSpec[]> {
  return (await loadFlowDocuments(qaRoot, directory)).map((document) => document.flow);
}

export async function loadFlowDocuments(
  qaRoot: string,
  directory = qaRoot,
  onError?: (error: unknown) => void,
  registry?: ProviderRegistry
): Promise<LoadedFlow[]> {
  qaRoot = resolve(qaRoot);
  directory = resolve(directory);
  if (!inside(qaRoot, directory))
    throw new Error(`${directory}:1:1 $: flow directory must be inside ${qaRoot}`);
  await rejectSymlinks(qaRoot, directory);
  const configSource = await optionalSource(join(qaRoot, "config.yaml"), qaRoot);
  if (configSource) validate(qaConfigSchema, configSource);
  const { files, suites } = await discoverFlowSources(qaRoot);
  function report(error: unknown) {
    if (!onError) throw error;
    onError(error);
  }
  for (const file of suites.sort()) {
    try {
      validate(suiteSchema, await readSource(file, qaRoot));
    } catch (error) {
      report(error);
    }
  }
  const { readable } = await readFlowKeys(qaRoot, files, report);
  const selected = readable.filter((file) => inside(directory, file));
  if (!selected.length && !files.some((file) => inside(directory, file)))
    throw new Error(`${directory}:1:1 $: no flows found (*.flow.yaml or *.flow.ts)`);
  const providers = registry ?? (await loadProviderRegistry());
  const flows: LoadedFlow[] = [];
  const inventories = new Map<string, AcceptanceSnapshot["flows"]>();
  for (const file of selected) {
    try {
      flows.push(await loadDocument(file, qaRoot, providers, inventories));
    } catch (error) {
      report(error);
    }
  }
  return flows;
}

function validateConfig(source: RevisionSource, providers: ProviderRegistry) {
  const config = validate(qaConfigSchema, source);
  for (const [name, target] of Object.entries(config.targets ?? {})) {
    if (!target.access) continue;
    try {
      providers.resolve("access", target.access, name);
    } catch (error) {
      throw sourceError(source, {
        path: ["targets", name, "access"],
        message: (error as Error).message,
      });
    }
  }
  return config;
}

export async function loadConfig(qaRoot: string, providers?: ProviderRegistry) {
  qaRoot = resolve(qaRoot);
  const source = await optionalSource(join(qaRoot, "config.yaml"), qaRoot);
  return source ? validateConfig(source, providers ?? (await loadProviderRegistry())) : {};
}

async function discoverFlowSources(qaRoot: string) {
  const files: string[] = [];
  const suites: string[] = [];
  async function walk(path: string) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(path, entry.name));
      else if (entry.isFile()) {
        if (entry.name === "_suite.yaml") suites.push(join(path, entry.name));
        else if (/\.flow\.(yaml|ts)$/.test(entry.name)) files.push(join(path, entry.name));
      } else if (entry.isSymbolicLink() && entry.name === "_suite.yaml") {
        suites.push(join(path, entry.name));
      }
    }
  }
  await walk(qaRoot);
  return { files: files.sort(), suites: suites.sort() };
}
async function coveringFlows(qaRoot: string, directory: string) {
  const { files, suites } = await discoverFlowSources(directory);
  const nested = new Set(suites.map(dirname).filter((path) => path !== directory));
  const flows: AcceptanceSnapshot["flows"] = [];
  for (const file of files) {
    let current = dirname(file);
    while (current !== directory && !nested.has(current)) current = dirname(current);
    if (current !== directory) continue;
    const content = await readSourceContent(file, qaRoot);
    let value: unknown;
    try {
      value = parseSource(file, content).value;
    } catch {
      // Flow validation reports this diagnostic when the file itself is selected.
      continue;
    }
    if (!value || typeof value !== "object" || !("key" in value) || typeof value.key !== "string")
      continue;
    const covers = coversSchema.safeParse("covers" in value ? value.covers : []);
    if (covers.success && covers.data.length)
      flows.push({ flow: value.key, covers: [...new Set(covers.data)] });
  }
  return flows;
}

async function readFlowKeys(
  qaRoot: string,
  files: string[],
  report: (error: unknown) => void = (error) => {
    throw error;
  }
) {
  const keys = new Map<string, string>();
  const readable: string[] = [];
  for (const file of files.sort()) {
    // Global identity is checked even when only a subtree's full specs are requested.
    let source: FlowSource;
    try {
      source = await readSource(file, qaRoot);
    } catch (error) {
      report(error);
      continue;
    }
    const key =
      source.value !== null && typeof source.value === "object" && "key" in source.value
        ? source.value.key
        : undefined;
    if (typeof key === "string") {
      const previous = keys.get(key);
      if (previous)
        throw sourceError(source, {
          path: ["key"],
          message: `duplicate flow key ${key}; already defined in ${previous}`,
        });
      keys.set(key, file);
    }
    readable.push(file);
  }
  return { keys, readable };
}
/** Uses the same static parsers and root-wide identity rules as suite loading; never executes flows. */
export async function loadFlowKeys(qaRoot: string): Promise<ReadonlyMap<string, string>> {
  qaRoot = resolve(qaRoot);
  await rejectSymlinks(qaRoot, qaRoot);
  const { files } = await discoverFlowSources(qaRoot);
  return (await readFlowKeys(qaRoot, files)).keys;
}
