import { createHash } from "node:crypto";
import type { ExecutionPlan } from "@corvo/qa-engine";
import { readFile } from "node:fs/promises";
import {
  acceptanceSnapshotSchema,
  resultTraceSchema,
  runContextSchema,
  type ResultTrace,
} from "@corvo/qa-engine/protocol";

export async function readRunContext(file: string | undefined) {
  if (!file) return undefined;
  try {
    return runContextSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch {
    throw new Error("Could not read --run-context as valid QA run context JSON");
  }
}

export function resultCaseId(projectId: string, flow: string) {
  return `case:${projectId}:${flow}`;
}

export function resultExecutionId(firstAttemptId: string) {
  return `execution:${firstAttemptId}`;
}

function fingerprint(domain: string, values: readonly unknown[]) {
  return createHash("sha256")
    .update(JSON.stringify([domain, 1, ...values]))
    .digest("hex");
}

export function buildResultTrace(input: {
  projectId: string;
  flow: string;
  attemptId: string;
  plan?: Pick<ExecutionPlan, "acceptance" | "covers" | "traceability">;
  context?: ResultTrace["context"];
  started?: boolean;
  retryOf?: string;
  batchId?: string;
  trial?: ResultTrace["trial"];
  caseRevision?: string | null;
  target?: string;
  targetRevision?: string | null;
  commit?: string | null;
  parameters: Partial<ResultTrace["parameters"]>;
  environment?: {
    origin?: string | null;
    config?: string | null;
    suite?: string | null;
    zone?: string | null;
    cli?: string | null;
    engine?: string | null;
    node?: string | null;
    dirty?: boolean | null;
  };
}): ResultTrace {
  const parameters = resultTraceSchema.shape.parameters.parse({
    runtime: input.parameters.runtime ?? null,
    modelAccess: input.parameters.modelAccess ?? null,
    placement: input.parameters.placement ?? null,
    agentAt: input.parameters.agentAt ?? null,
    headed: input.parameters.headed ?? null,
    level: input.parameters.level ?? null,
    device: input.parameters.device ?? input.context?.device ?? null,
    persona: input.parameters.persona ?? null,
    replay: input.parameters.replay ?? null,
  });
  const { origin, config, suite, zone, cli, engine, node, dirty } = input.environment ?? {};
  const acceptance = acceptanceSnapshotSchema.safeParse(input.plan?.acceptance);
  return resultTraceSchema.parse({
    schemaVersion: 1,
    projectId: input.projectId,
    caseId: resultCaseId(input.projectId, input.plan?.traceability?.caseId ?? input.flow),
    ...(acceptance.success && { acceptance: acceptance.data }),
    ...(input.plan?.covers && { covers: input.plan.covers }),
    ...(input.plan?.traceability && { traceability: input.plan.traceability }),
    ...(input.context && { context: input.context }),
    caseRevision: input.caseRevision ?? null,
    executionId: resultExecutionId(input.retryOf ?? input.attemptId),
    attemptId: input.attemptId,
    attempt: input.retryOf ? 2 : 1,
    started: input.started ?? true,
    retryOf: input.retryOf ?? null,
    batchId: input.batchId ?? null,
    trial: input.trial ?? null,
    target: input.target ?? null,
    targetRevision: input.targetRevision ?? null,
    commit: input.commit ?? null,
    parameters,
    parameterFingerprint: fingerprint("parameters", Object.values(parameters)),
    environmentFingerprint: fingerprint("environment", [
      input.target,
      origin,
      input.targetRevision,
      input.commit,
      config,
      suite,
      zone,
      cli,
      engine,
      node,
      dirty,
      parameters.placement,
    ]),
  });
}
