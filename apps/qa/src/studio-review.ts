import { validateCodexSubscriptionModels } from "@corvo/qa-agents";
import { readModelEnv, resolveRunModel, resolveRoleModels } from "./run-model";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { compile, isProtectedTarget, targetAllowsUrl } from "@corvo/qa-engine";
import { loadConfig, loadFlowDocument, type LoadedFlow } from "./flow-loader";
import { confirmRunEstimate } from "./budget-confirmation";
import { FileRunStore } from "./adapters/file-run-store";

export class StudioError extends Error {
  status: number;
  runId?: string;
  constructor(message: string, status = 409, runId?: string) {
    super(message);
    this.status = status;
    this.runId = runId;
  }
}
export function studioRevision(
  config: Awaited<ReturnType<typeof loadConfig>>,
  doc: LoadedFlow,
  model?: string,
  provider = "anthropic",
  auth = "subscription"
) {
  return createHash("sha256")
    .update(JSON.stringify([config, doc.definitions, model, provider, auth]))
    .digest("hex");
}
export async function reviewFlow(
  root: string,
  project: string,
  source: string,
  id: string,
  name: string
) {
  const config = await loadConfig(root);
  const target = config.targets && Object.hasOwn(config.targets, name) && config.targets[name];
  if (!target || config.projectId !== project || !targetAllowsUrl(target, target.url))
    throw new StudioError("This test environment is unavailable.", 400);
  if (isProtectedTarget(name, target))
    throw new StudioError("Protected environments require the CLI.", 403);
  const doc = await loadFlowDocument(resolve(root, source), root);
  if (createHash("sha256").update(doc.flow.key).digest("hex") !== id)
    throw new StudioError("Configuration changed; review again.");
  const env = { ...(await readModelEnv(root)), ...process.env };
  const selection = resolveRunModel(doc.flow.modelSettings, env, {}, false, join(root, ".env"));
  const catalog = new Map<string, string>();
  resolveRoleModels(config, selection, env, doc.flow.key, catalog);
  await validateCodexSubscriptionModels(catalog);
  const { model, provider, auth } = selection;
  const plan = compile(doc.flow, undefined, { providers: doc.providers });
  const estimate: string[] = [];
  let prompt = "";
  const store = new FileRunStore(root);
  await confirmRunEstimate({
    flows: [plan.key],
    recentUsage: store.recentUsage.bind(store),
    thresholds: config.confirmAbove,
    subscription: auth === "subscription",
    attempts: 1,
    interactive: true,
    output: (line) => estimate.push(line),
    confirm: async (message) => {
      prompt = message;
      return true;
    },
  });
  const url = new URL(target.url);
  return {
    revision: studioRevision(config, doc, model, provider, auth),
    estimate,
    prompt,
    flow: plan.key,
    target: name,
    url: url.origin + url.pathname,
    budget: plan.budget ?? null,
    recording: plan.record,
    policy: plan.prod,
    runtime: `${provider === "openai" ? "Codex" : "Claude Code"} with ${auth === "subscription" ? "subscription login" : "API key"} on the local host (one attempt)${model ? " · " + model : ""}`,
  };
}
export type Review = Awaited<ReturnType<typeof reviewFlow>>;
