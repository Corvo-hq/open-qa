import { expect, it } from "vitest";
import {
  readExecutionSnapshot,
  executionSnapshotSchema,
  withExecutionObservation,
  type ExecutionSnapshot,
} from "./execution-snapshot";
import { qaConfigSchema } from "./flow";
import type { JsonObject } from "./protocol/common";

it("distinguishes legacy, unsupported and invalid snapshots without exposing input", () => {
  expect(readExecutionSnapshot(undefined)).toEqual({
    status: "not-recorded",
    label: "Not recorded",
  });
  expect(readExecutionSnapshot({ schemaVersion: 99, token: "secret-sentinel" })).toEqual({
    status: "unsupported",
    schemaVersion: 99,
    label: "Unsupported snapshot version",
  });
  expect(
    JSON.stringify(readExecutionSnapshot({ schemaVersion: 1, token: "secret-sentinel" }))
  ).not.toContain("secret-sentinel");
  expect(executionSnapshotSchema.safeParse({ schemaVersion: 1 }).success).toBe(false);
});

it("validates explicit project identity and IANA time zones", () => {
  expect(
    qaConfigSchema.parse({
      projectId: "c7fced1c-f663-44d8-bd67-06a2ebbb4835",
      timeZone: "Asia/Taipei",
    }).timeZone
  ).toBe("Asia/Taipei");
  expect(qaConfigSchema.safeParse({ projectId: "../secret" }).success).toBe(false);
  expect(qaConfigSchema.safeParse({ timeZone: "not-a-zone" }).success).toBe(false);
});

function snapshot(): ExecutionSnapshot {
  return {
    schemaVersion: 1,
    capturedAt: 0,
    projectId: "test-project",
    timeZone: { value: "UTC", source: "config" },
    definitions: {
      flow: { source: "test.flow.yaml", sha256: "a".repeat(64) },
      suite: null,
      config: null,
    },
    target: {
      name: "local",
      origin: "http://localhost",
      allow: ["localhost"],
      access: "none",
      prodSafeOnly: false,
    },
    effective: {
      prod: "never",
      tier: null,
      budget: null,
      record: [],
      retries: 0,
      headed: false,
      level: null,
    },
    declared: {
      runtime: "claude-code",
      modelAccess: "login",
      placement: "local-host",
      capabilities: {
        surfaces: ["web"],
        recording: ["rrweb"],
        levels: ["semantic", "pixel", "hybrid"],
      },
    },
    observed: {
      runtime: null,
      modelAccess: null,
      credentialSource: null,
      placement: null,
      capabilities: null,
    },
    versions: { cli: "0.0.0", engine: "0.0.0", node: "22.23.4", commit: null, dirty: null },
    environment: { subscriptionToken: "unknown", cloudflareAccess: "unknown" },
  };
}

it("requires a version bump for shape changes while keeping strict v1 allowlists", () => {
  const current = snapshot();
  expect(readExecutionSnapshot(current).status).toBe("recorded");
  expect(readExecutionSnapshot({ ...current, newField: "secret-sentinel" })).toEqual({
    status: "invalid",
    label: "Invalid execution snapshot",
  });
  expect(
    readExecutionSnapshot({ ...current, schemaVersion: 99, newField: "secret-sentinel" })
  ).toEqual({
    status: "unsupported",
    schemaVersion: 99,
    label: "Unsupported snapshot version",
  });
});

it("records independent agent placement and env access in v3 without loosening v1 or v2", () => {
  const base = snapshot();
  const updated = {
    ...base,
    schemaVersion: 3,
    target: { ...base.target, revision: "b".repeat(40) },
    declared: { ...base.declared, placement: "e2b", agentAt: "stage", modelAccess: "env" },
    observed: { ...base.observed, modelAccess: "env", credentialSource: "model-env" },
  };
  expect(readExecutionSnapshot(updated).status).toBe("recorded");
  expect(readExecutionSnapshot({ ...updated, schemaVersion: 1 }).status).toBe("invalid");
  expect(readExecutionSnapshot({ ...updated, schemaVersion: 2 }).status).toBe("invalid");
  const merged = withExecutionObservation(
    { executionSnapshot: updated },
    updated.observed as ExecutionSnapshot["observed"]
  );
  expect(readExecutionSnapshot(merged.executionSnapshot)).toMatchObject({
    status: "recorded",
    snapshot: updated,
  });
  expect(
    readExecutionSnapshot({ ...updated, declared: { ...updated.declared, agentAt: "other" } })
      .status
  ).toBe("invalid");
});

it("merges detached observations without changing the original snapshot or other metadata", () => {
  const original = snapshot();
  const metadata = { batchId: "batch-1", executionSnapshot: original };
  const observation: ExecutionSnapshot["observed"] = { ...original.observed, placement: "e2b" };
  const merged = withExecutionObservation(metadata, observation);
  observation.placement = null;
  const result = readExecutionSnapshot(merged.executionSnapshot);
  expect(merged.batchId).toBe("batch-1");
  expect(result.status).toBe("recorded");
  if (result.status !== "recorded") throw new Error("Expected a recorded snapshot");
  expect(result.snapshot.observed.placement).toBe("e2b");
  (merged.executionSnapshot as ExecutionSnapshot).definitions.flow.source = "changed";
  expect(original.observed.placement).toBeNull();
  expect(original.definitions.flow.source).toBe("test.flow.yaml");
});

it.each<JsonObject | undefined>([
  undefined,
  { executionSnapshot: { schemaVersion: 2 } },
  { executionSnapshot: {} },
])("rejects observations without a supported snapshot", (metadata) => {
  expect(() => withExecutionObservation(metadata, snapshot().observed)).toThrow(
    /^Cannot record observations without a valid execution snapshot$/
  );
});

it("reads strict legacy v1 and new v2 while old readers report v2 as unsupported", () => {
  const legacy = snapshot();
  const current = {
    ...legacy,
    schemaVersion: 2,
    target: { ...legacy.target, revision: "a".repeat(40) },
  };
  expect(readExecutionSnapshot(legacy)).toMatchObject({
    status: "recorded",
    snapshot: { schemaVersion: 1 },
  });
  expect(readExecutionSnapshot(current)).toMatchObject({ status: "recorded", snapshot: current });
  expect(readExecutionSnapshot({ ...legacy, target: current.target }).status).toBe("invalid");
  const v1Schema = executionSnapshotSchema.options[0];
  const oldReader = (value: typeof legacy | typeof current) =>
    value.schemaVersion !== 1
      ? { status: "unsupported", schemaVersion: value.schemaVersion }
      : { status: v1Schema.safeParse(value).success ? "recorded" : "invalid" };
  expect(oldReader(legacy)).toEqual({ status: "recorded" });
  expect(oldReader(current)).toEqual({ status: "unsupported", schemaVersion: 2 });
  for (const value of [legacy, current]) {
    const merged = withExecutionObservation(
      { executionSnapshot: value },
      { ...value.observed, placement: "e2b" }
    );
    expect(readExecutionSnapshot(merged.executionSnapshot)).toMatchObject({
      status: "recorded",
      snapshot: {
        schemaVersion: value.schemaVersion,
        observed: { placement: "e2b" },
      },
    });
  }
});

it("records either supported declared executor and rejects unknown placements", () => {
  const current = snapshot();
  current.declared.placement = "e2b";
  expect(readExecutionSnapshot(current).status).toBe("recorded");
  expect(
    readExecutionSnapshot({ ...current, declared: { ...current.declared, placement: "other" } })
      .status
  ).toBe("invalid");
});

it("records USD budgets in v4 without weakening legacy snapshot allowlists", () => {
  const base = snapshot();
  const current = {
    ...base,
    schemaVersion: 4,
    effective: { ...base.effective, budget: { actions: 50, minutes: 3, usd: 1 } },
    declared: { ...base.declared, agentAt: "host" },
  };
  expect(readExecutionSnapshot(current)).toMatchObject({ status: "recorded", snapshot: current });
  for (const schemaVersion of [1, 2, 3])
    expect(readExecutionSnapshot({ ...current, schemaVersion }).status).toBe("invalid");
  const merged = withExecutionObservation({ executionSnapshot: current }, base.observed);
  expect(readExecutionSnapshot(merged.executionSnapshot)).toMatchObject({
    status: "recorded",
    snapshot: { schemaVersion: 4, effective: { budget: { usd: 1 } } },
  });
});

it("reads strict legacy snapshots beside v6 and preserves each observation version", () => {
  const legacy = snapshot();
  const current = executionSnapshotSchema.parse({
    ...legacy,
    schemaVersion: 6,
    declared: {
      ...legacy.declared,
      agentAt: "host",
      heal: { runtime: "pi", model: "fake", modelAccess: "env" },
      capabilities: { ...legacy.declared.capabilities, surfaces: ["web"] },
    },
  });
  for (const stored of [legacy, current]) {
    const result = withExecutionObservation(
      { executionSnapshot: stored },
      { ...legacy.observed, capabilities: current.declared.capabilities }
    );
    const read = readExecutionSnapshot(result.executionSnapshot);
    expect(read.status).toBe("recorded");
    if (read.status !== "recorded") throw new Error("Missing snapshot");
    expect(read.snapshot.schemaVersion).toBe(stored.schemaVersion);
    expect(read.snapshot.observed.capabilities?.surfaces).toEqual(["web"]);
  }
  expect(
    readExecutionSnapshot({
      ...current,
      declared: {
        ...current.declared,
        capabilities: { ...legacy.declared.capabilities, surfaces: ["unknown"] },
      },
    }).status
  ).toBe("invalid");
  expect(
    readExecutionSnapshot({
      ...legacy,
      declared: {
        ...legacy.declared,
        capabilities: { ...current.declared.capabilities, surfaces: ["unknown"] },
      },
    }).status
  ).toBe("invalid");
});
