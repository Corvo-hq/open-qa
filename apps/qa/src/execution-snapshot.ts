import { isProtectedTarget } from "@corvo/qa-engine";
import { gitEnvironment } from "./git-environment";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import {
  SecretRedactor,
  executionSnapshotSchema,
  type ExecutionPlan,
  type ExecutionSnapshot,
  type QaConfig,
} from "@corvo/qa-engine";
import type { LoadedFlow } from "./flow-loader";
import { privateEnvSecrets } from "./engine";

const execute = promisify(execFile);
async function packageVersion(url: URL): Promise<string> {
  try {
    const metadata = JSON.parse(await readFile(url, "utf8")) as { version?: unknown } | null;
    return typeof metadata?.version === "string" && metadata.version ? metadata.version : "unknown";
  } catch {
    return "unknown";
  }
}
export async function sourceVersions(
  root: string,
  modelKeys?: readonly string[]
): Promise<ExecutionSnapshot["versions"]> {
  const versions = await Promise.all([
    packageVersion(new URL("../package.json", import.meta.url)),
    packageVersion(new URL(import.meta.resolve("@corvo/qa-engine/package.json"))),
  ]);
  let commit: string | null = null;
  let dirty: boolean | null = null;
  try {
    const revision = await execute("git", ["rev-parse", "HEAD"], {
      cwd: root,
      env: gitEnvironment(modelKeys),
      timeout: 3000,
    });
    const status = await execute("git", ["status", "--porcelain", "--untracked-files=normal"], {
      cwd: root,
      env: gitEnvironment(modelKeys),
      timeout: 3000,
    });
    commit = /^[a-f0-9]{40,64}$/.test(revision.stdout.trim()) ? revision.stdout.trim() : null;
    dirty = !!status.stdout.trim();
  } catch {
    /* Non-Git projects still have package versions. */
  }
  return {
    cli: versions[0],
    engine: versions[1],
    node: process.versions.node,
    commit,
    dirty,
  };
}
export function captureExecutionSnapshot(input: {
  config: QaConfig;
  definitions: LoadedFlow["definitions"];
  plan: ExecutionPlan;
  targetName: string;
  runtime: "claude-code" | "codex" | "pi";
  retries: 0 | 1;
  placement?: "local-host" | "e2b";
  agentAt?: "host" | "stage";
  modelAccess?: "login" | "env";
  headed?: boolean;
  level?: string;
  versions: ExecutionSnapshot["versions"];
  env: NodeJS.ProcessEnv;
  publicEnv?: readonly string[];
  subscriptionToken?: string;
  systemSecrets?: readonly string[];
}): ExecutionSnapshot {
  const { config, plan, targetName } = input;
  const target = config.targets![targetName];
  let zone: ExecutionSnapshot["timeZone"];
  if (config.timeZone) zone = { value: config.timeZone, source: "config" };
  else {
    const value = Intl.DateTimeFormat().resolvedOptions().timeZone;
    zone = value ? { value, source: "machine" } : { value: "UTC", source: "fallback" };
  }
  const webDevices = Object.fromEntries(
    Object.entries(plan.views).flatMap(([view, spec]) => (spec.device ? [[view, spec.device]] : []))
  );
  const hasDevice = Object.keys(webDevices).length > 0;
  const schemaVersion = hasDevice || input.runtime === "pi" ? 8 : 7;
  const snapshot = executionSnapshotSchema.parse({
    schemaVersion,
    capturedAt: Date.now(),
    projectId: config.projectId,
    timeZone: zone,
    definitions: input.definitions,
    target: {
      ...(target.revision && { revision: target.revision }),
      name: targetName,
      origin: new URL(target.url).origin,
      allow: target.allow,
      access: target.access ?? "none",
      prodSafeOnly: isProtectedTarget(targetName, target),
    },
    effective: {
      prod: plan.prod,
      tier: plan.tier ?? null,
      budget: plan.budget ?? null,
      record: plan.record,
      retries: input.retries,
      headed: !!input.headed,
      level: input.level ?? null,
    },
    declared: {
      ...(hasDevice && { webDevices }),
      heal: {
        runtime: config.heal?.runtime ?? input.runtime,
        model: config.heal?.model ?? null,
        modelAccess: config.heal?.runtime === "pi" ? "env" : (input.modelAccess ?? "login"),
      },
      runtime: input.runtime,
      modelAccess: input.modelAccess ?? "login",
      agentAt: input.agentAt ?? "host",
      placement: input.placement ?? "local-host",
      capabilities: {
        surfaces: [...new Set(Object.values(plan.views).map((view) => view.surface))],
        providers: plan.providers ?? [],
        recording: ["rrweb"],
        levels: ["semantic", "pixel", "hybrid"],
      },
    },
    observed: {
      ...(schemaVersion === 8 && { browserViews: [] }),
      runtime: null,
      modelAccess: null,
      credentialSource: null,
      placement: null,
      capabilities: null,
    },
    versions: input.versions,
    environment: {
      subscriptionToken:
        input.runtime === "claude-code" ? (input.subscriptionToken ? "set" : "missing") : "unknown",
      cloudflareAccess:
        target.access === "cloudflare"
          ? input.env.QA_CF_ACCESS_CLIENT_ID && input.env.QA_CF_ACCESS_CLIENT_SECRET
            ? "set"
            : "missing"
          : "unknown",
    },
  });
  const redactor = new SecretRedactor();
  redactor.add(
    [
      ...privateEnvSecrets(input.env, input.publicEnv),
      input.subscriptionToken,
      ...(input.systemSecrets ?? []),
    ].filter((value): value is string => !!value)
  );
  if (
    redactor.text(snapshot.projectId) !== snapshot.projectId ||
    redactor.text(snapshot.timeZone.value) !== snapshot.timeZone.value
  )
    throw new Error(
      "Execution snapshot contains sensitive configuration in public identity fields"
    );
  if (
    (snapshot.schemaVersion === 5 ||
      snapshot.schemaVersion === 6 ||
      snapshot.schemaVersion === 7 ||
      snapshot.schemaVersion === 8) &&
    snapshot.declared.heal.model
  )
    snapshot.declared.heal.model = redactor.text(snapshot.declared.heal.model);
  // Only free text is masked. Never rewrite keys, enums, digests or source versions.
  const revision = (value: ExecutionSnapshot["definitions"]["suite"]) =>
    value ? { ...value, source: redactor.text(value.source) } : null;
  snapshot.definitions = {
    flow: {
      ...snapshot.definitions.flow,
      source: redactor.text(snapshot.definitions.flow.source),
    },
    suite: revision(snapshot.definitions.suite),
    config: revision(snapshot.definitions.config),
  };
  const { target: snapshotTarget } = snapshot;
  snapshotTarget.name = redactor.text(snapshotTarget.name);
  if (snapshotTarget.origin && redactor.text(snapshotTarget.origin) !== snapshotTarget.origin)
    snapshotTarget.origin = null;
  snapshotTarget.allow = snapshotTarget.allow.map((host) => redactor.text(host));
  return snapshot;
}
