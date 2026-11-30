import { isProtectedTarget } from "@corvo/qa-engine";
import { createHash } from "node:crypto";
import { opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  compile,
  isDraftPath,
  lifecycleOf,
  flowSchema,
  mergeFlowDefaults,
  qaConfigSchema,
  suiteSchema,
  type FlowSpec,
  type QaConfig,
} from "@corvo/qa-engine";
import { FileRunReader, parseTypeScriptSource, parseYamlSource } from "@corvo/qa-inspect/server";
import { projectStatus } from "@corvo/qa-inspect";
import { assertDirectory, readSafeFile } from "./files.mjs";
import type { ReadContext, ReadResult } from "./port";
import type { Catalog, CatalogFlow, Configuration, FlowDefinition, Setting } from "./catalog-types";
import { validId } from "./urls";
import type { LifecycleReader } from "./lifecycle-reader";

const missing = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";
const identifier = (key: string) => createHash("sha256").update(key).digest("hex");
const names = (value: string | string[] | undefined) =>
  typeof value === "string" ? [value] : (value ?? []);
export function safeAddress(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}
function text(value: string) {
  return value
    .replace(/https?:\/\/[^\s<>"']+/g, (match) => safeAddress(match) ?? "[address omitted]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .slice(0, 4096);
}
type Layer = { value: unknown; source: string; prefix?: string };
function leaf(value: unknown, path: string[]): unknown {
  for (const key of path) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}
function settings(value: unknown, layers: Layer[]): Setting[] {
  const fields = [
    ["Record", "record"],
    ["Action budget", "budget.actions"],
    ["Time budget", "budget.minutes"],
    ["Flow production safety", "prod"],
    ["Tier", "tier"],
  ];
  return fields.flatMap(([label, field]) => {
    const path = field.split(".");
    const item = leaf(value, path);
    if (item === undefined) return [];
    const owner = layers.find((layer) => leaf(layer.value, path) !== undefined);
    return [
      {
        label,
        value: text(
          Array.isArray(item)
            ? item.join(", ")
            : `${item}${field === "budget.minutes" ? " minutes" : ""}`
        ),
        source: owner ? `${text(owner.source)} at ${owner.prefix ?? ""}${field}` : "Schema default",
      },
    ];
  });
}
function definition(flow: FlowSpec, source: string, layers: Layer[]): FlowDefinition {
  return {
    status: flow.status === "draft" || isDraftPath(source) ? "draft" : "active",
    kind: flow.run ? "program" : "steps",
    name: text(flow.name),
    story: text(flow.story),
    source: text(source),
    tagSources: layers
      .filter((layer) => Array.isArray(leaf(layer.value, ["tags"])))
      .map((layer) => text(layer.source) + " at " + (layer.prefix ?? "") + "tags"),
    tags: (flow.tags ?? []).map(text),
    prod: flow.prod,
    steps: flow.steps.map((step, i) => ({
      id: text(step.id ?? `step-${i + 1}`),
      action: text(
        typeof step.do === "string"
          ? step.do
          : step.do
            ? Object.values(step.do).join("; ")
            : step.run
              ? "Run declared hook"
              : step.wait_for
                ? "Wait for condition"
                : "Check expectations"
      ),
      actors: names(step.actor ?? step.together).map(text),
      after: names(step.after).map(text),
      checks: (step.expect ?? []).flatMap((check) => Object.keys(check)).map(text),
    })),
    actors: Object.entries(flow.actors).map(([name, actor]) => ({
      name: text(name),
      role: text(actor.role ?? actor.kind ?? "user"),
      views: (actor.views ?? []).map(text),
    })),
    views: Object.entries(flow.views).map(([name, view]) => ({
      name: text(name),
      surface: view.surface,
      owner: text(view.owner ?? "Observer"),
      url: safeAddress(view.start),
    })),
    settings: settings(flow, layers),
  };
}
export class CatalogAdapter {
  constructor(
    private readonly qaRoot: string,
    private readonly projectId: string,
    private readonly lifecycle?: LifecycleReader
  ) {}
  private authorize(context: ReadContext) {
    if (context.principal !== "local-owner" || context.projectId !== this.projectId)
      throw new Error("Project is not accessible");
  }
  private async config(): Promise<QaConfig | null> {
    try {
      const input = parseYamlSource(
        "config.yaml",
        await readSafeFile(this.qaRoot, "config.yaml")
      ).value;
      const config = qaConfigSchema.parse(input);
      if (config.projectId !== this.projectId) throw new Error("Project changed");
      return config;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }
  private async read<T>(context: ReadContext, operation: () => Promise<T>): Promise<ReadResult<T>> {
    this.authorize(context);
    const metadata = {
      schemaVersion: 1,
      source: "local",
      capturedAt: new Date().toISOString(),
      completeness: "complete",
    } as const;
    try {
      return { ...metadata, kind: "success", data: await operation() };
    } catch {
      return { ...metadata, completeness: "partial", kind: "error", code: "unavailable" };
    }
  }
  async configuration(context: ReadContext): Promise<ReadResult<Configuration>> {
    return this.read(context, async () => {
      const config = await this.config();
      if (!config) return { state: "missing", settings: [], targets: [] };
      return {
        state: "available",
        settings: [
          { label: "Project", value: this.projectId, source: "config.yaml at projectId" },
          {
            label: "Time zone",
            value: config.timeZone ?? "UTC",
            source: config.timeZone ? "config.yaml at timeZone" : "Studio display default",
          },
          ...settings(config.defaults, [
            { value: config.defaults, source: "config.yaml", prefix: "defaults." },
          ]),
        ],
        targets: Object.entries(config.targets ?? {}).map(([name, target]) => ({
          name: text(name),
          url: safeAddress(target.url),
          allow: target.allow.map(text),
          access: target.access ?? null,
          revision: target.revision ?? null,
          resources: (["db", "logs", "github"] as const).flatMap((key) => {
            const ref = target.systems?.[key];
            return ref
              ? [key + ": " + (/^[a-z0-9_.-]{1,128}$/i.test(ref) ? ref : "Configured")]
              : [];
          }),
          bindings: Object.keys(target.systems?.secrets ?? {}).map(text),
          prodSafeOnly: isProtectedTarget(name, target),
          policySource:
            name === "prod"
              ? "Built-in prod environment restriction"
              : target.prodSafeOnly === undefined
                ? "Schema default"
                : `config.yaml at targets.${text(name)}.prodSafeOnly`,
          source: `config.yaml at targets.${text(name)}`,
        })),
      };
    });
  }
  private async applyLifecycle(
    flows: CatalogFlow[],
    revisions: ReadonlyMap<string, { key: string; revision: string }>
  ): Promise<Catalog["lifecycle"]> {
    if (!this.lifecycle) return "files";
    let records: Awaited<ReturnType<LifecycleReader["read"]>>;
    try {
      records = await this.lifecycle.read(
        this.projectId,
        [...revisions.values()].map(({ key }) => key)
      );
    } catch {
      return "unavailable";
    }
    for (const flow of flows) {
      const current = revisions.get(flow.id);
      if (current && flow.definition)
        flow.definition.status = lifecycleOf(records.get(current.key), current.revision);
    }
    return "database";
  }
  async catalog(context: ReadContext): Promise<ReadResult<Catalog>> {
    const result = await this.read(context, async () => {
      const config = await this.config();
      const flows: CatalogFlow[] = [];
      const revisions = new Map<string, { key: string; revision: string }>();
      let partial = false;
      if (config) {
        const files: string[] = [];
        let scanned = 0;
        const walk = async (directory = "", depth = 0): Promise<void> => {
          if (depth > 12) throw new Error("Catalog depth limit reached");
          for await (const entry of await opendir(await assertDirectory(this.qaRoot, directory))) {
            if (++scanned > 2000) throw new Error("Catalog scan limit reached");
            if (
              entry.name.startsWith(".") ||
              (directory === "" &&
                ["runs", "node_modules", "recordings", "artifacts"].includes(entry.name))
            )
              continue;
            const relative = join(directory, entry.name);
            if (entry.isDirectory()) await walk(relative, depth + 1);
            else if (/\.flow\.(yaml|ts)$/.test(entry.name)) files.push(relative);
          }
        };
        await walk();
        const keys = new Set<string>();
        for (const file of files.sort()) {
          let key = file;
          let suite = dirname(file);
          try {
            const content = await readSafeFile(this.qaRoot, file, 262144);
            const value = (/\.ts$/.test(file) ? parseTypeScriptSource : parseYamlSource)(
              file,
              content
            ).value;
            let suiteValue: unknown = {};
            let suiteSource: string | undefined;
            for (let directory = dirname(file); ; directory = dirname(directory)) {
              const candidate = join(directory, "_suite.yaml");
              try {
                suiteValue = suiteSchema.parse(
                  parseYamlSource(candidate, await readSafeFile(this.qaRoot, candidate)).value
                );
                suiteSource = candidate;
                suite = directory;
                break;
              } catch (error) {
                if (!missing(error)) throw error;
              }
              if (directory === ".") break;
            }
            const flow = flowSchema.parse(
              mergeFlowDefaults(config.defaults ?? {}, suiteValue, value)
            );
            compile(flow);
            if (keys.has(flow.key)) throw new Error("Duplicate flow key");
            keys.add(flow.key);
            key = flow.key;
            revisions.set(identifier(key), {
              key,
              revision: createHash("sha256").update(content).digest("hex"),
            });
            flows.push({
              id: identifier(key),
              key: text(key),
              source: text(file),
              suite: suite === "." ? "Ungrouped" : text(suite),
              definition: definition(flow, file, [
                { value, source: file },
                ...(suiteSource ? [{ value: suiteValue, source: suiteSource }] : []),
                { value: config.defaults, source: "config.yaml", prefix: "defaults." },
              ]),
              problem: null,
              history: [],
            });
          } catch {
            partial = true;
            flows.push({
              id: identifier(`invalid:${file}`),
              key: "",
              source: text(file),
              suite: suite === "." ? "Ungrouped" : text(suite),
              definition: null,
              problem:
                "Couldn't read this flow. Check its definition, suite and defaults in the repository.",
              history: [],
            });
          }
        }
      }
      let historyPartial = false;
      try {
        const runs = await assertDirectory(this.qaRoot, "runs");
        const reader = new FileRunReader(this.qaRoot);
        let count = 0;
        for await (const entry of await opendir(runs)) {
          if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
          if (++count > 1000) {
            historyPartial = true;
            break;
          }
          if (!validId(entry.name)) {
            historyPartial = true;
            continue;
          }
          try {
            const { run, result } = await reader.readMetadata(entry.name);
            if (!run.flow || run.flow.length > 4096) throw new Error("Invalid flow key");
            const id = identifier(run.flow);
            let flow = flows.find((flow) => flow.id === id);
            if (!flow) {
              flow = {
                id,
                key: text(run.flow),
                source: null,
                suite: "Recorded history",
                definition: null,
                problem: null,
                history: [],
              };
              flows.push(flow);
            }
            const projected = projectStatus({ verdict: result?.verdict });
            const status = {
              status: projected.status,
              word: projected.word,
              tone: projected.tone,
              icon: projected.icon,
            };
            flow.history.push({ id: run.id, startedAt: run.startedAt, status });
          } catch {
            historyPartial = true;
          }
        }
      } catch (error) {
        if (!missing(error)) historyPartial = true;
      }
      for (const flow of flows)
        flow.history.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
      const lifecycle = await this.applyLifecycle(flows, revisions);
      return {
        state: config ? ("available" as const) : ("missing" as const),
        flows,
        targets: Object.entries(config?.targets ?? {}).map(([name, target]) => ({
          name: text(name),
          prodSafeOnly: isProtectedTarget(name, target),
        })),
        timeZone: config?.timeZone ?? "UTC",
        historyPartial,
        lifecycle,
        partial,
      };
    });
    if (result.kind === "success") {
      const { partial, ...data } = result.data as Catalog & { partial: boolean };
      return {
        ...result,
        data,
        completeness: partial || data.historyPartial ? "partial" : "complete",
      };
    }
    return result;
  }
}
