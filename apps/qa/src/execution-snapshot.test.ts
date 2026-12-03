import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { BUILTIN_SURFACES, compile, parseFlow, qaConfigSchema } from "@corvo/qa-engine";
import { captureExecutionSnapshot, sourceVersions } from "./execution-snapshot";

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  readFile: vi.fn(),
}));
afterEach(() => vi.mocked(readFile).mockReset());

function input(): Parameters<typeof captureExecutionSnapshot>[0] {
  return {
    config: qaConfigSchema.parse({
      projectId: "snapshot-project",
      timeZone: "Asia/Taipei",
      targets: { local: { url: "https://example.test", allow: ["example.test"] } },
    }),
    definitions: {
      flow: { source: "example.flow.yaml", sha256: "abcdef01".repeat(8) },
      suite: null,
      config: null,
    },
    plan: compile(
      parseFlow({
        key: "snapshot.smoke",
        name: "Snapshot",
        story: "Read a page",
        actors: { visitor: { views: ["web"] } },
        views: { web: { surface: "web" } },
        steps: [{ do: "Read page", expect: [{ "web.visible": { text: "Hello" } }] }],
      })
    ),
    targetName: "local",
    runtime: "claude-code",
    retries: 0,
    versions: {
      cli: "0.0.0",
      engine: "0.0.0",
      node: "22.23.4",
      commit: "abcdef01".repeat(5),
      dirty: false,
    },
    env: {},
  };
}

it("does not rewrite digests, commits or schema vocabulary when they match private env values", () => {
  const request = input();
  request.env = { PRIVATE_VALUE: "abcdef01", ADAPTER_ALIAS: "claude-code" };
  const snapshot = captureExecutionSnapshot(request);
  expect(snapshot.definitions.flow.sha256).toBe(request.definitions.flow.sha256);
  expect(snapshot.versions).toEqual(request.versions);
  expect(snapshot.declared.runtime).toBe("claude-code");
});

it("records resolved plan surfaces including email, desktop and testapp", () => {
  const request = input();
  expect(captureExecutionSnapshot(request).declared.capabilities.surfaces).toEqual(["web"]);
  request.plan.views = Object.fromEntries(
    BUILTIN_SURFACES.map((surface) => [surface, { surface }])
  );
  expect(captureExecutionSnapshot(request).declared.capabilities.surfaces).toEqual([
    ...BUILTIN_SURFACES,
  ]);
});

it("masks short explicit credentials in free text and removes sensitive origins", () => {
  const request = input();
  request.subscriptionToken = "abc";
  request.systemSecrets = ["def"];
  request.definitions.flow.source = "abc-def.flow.yaml";
  request.config.targets!.local.url = "https://abc.test";
  request.config.targets!.local.allow = ["abc.test"];
  const snapshot = captureExecutionSnapshot(request);
  expect(snapshot.target.origin).toBeNull();
  expect(snapshot.target.allow).toEqual(["[redacted].test"]);
  expect(snapshot.definitions.flow.source).toBe("[redacted]-[redacted].flow.yaml");
  expect(snapshot.definitions.flow.sha256).toBe(request.definitions.flow.sha256);
});

it("rejects a known secret in public identity with a fixed diagnostic", () => {
  const request = input();
  request.env.PRIVATE_VALUE = request.config.projectId;
  expect(() => captureExecutionSnapshot(request)).toThrow(
    /^Execution snapshot contains sensitive configuration in public identity fields$/
  );
});

it("preserves consumer public env values while masking private env in snapshot sources", () => {
  const request = input();
  request.env = { QA_PRODUCT_SENDER: "public-sender", PRIVATE_VALUE: "private-token" };
  request.publicEnv = ["QA_PRODUCT_SENDER"];
  request.definitions.flow.source = "public-sender-private-token.flow.yaml";
  expect(captureExecutionSnapshot(request).definitions.flow.source).toBe(
    "public-sender-[redacted].flow.yaml"
  );
  delete request.publicEnv;
  expect(captureExecutionSnapshot(request).definitions.flow.source).toBe(
    "[redacted]-[redacted].flow.yaml"
  );
});

it.each([
  { runtime: "claude-code", access: undefined, present: false, expected: ["missing", "unknown"] },
  { runtime: "claude-code", access: "cloudflare", present: true, expected: ["set", "set"] },
  { runtime: "codex", access: "cloudflare", present: false, expected: ["unknown", "missing"] },
  { runtime: "codex", access: undefined, present: true, expected: ["unknown", "unknown"] },
] as const)(
  "records applicable credential presence for $runtime / $access / $present",
  ({ runtime, access, present, expected }) => {
    const request = input();
    request.runtime = runtime;
    request.config.targets!.local.access = access;
    if (present) {
      request.subscriptionToken = "fake-subscription-token";
      request.env = {
        QA_CF_ACCESS_CLIENT_ID: "fake-client-id",
        QA_CF_ACCESS_CLIENT_SECRET: "fake-client-secret",
      };
    }
    expect(captureExecutionSnapshot(request).environment).toEqual({
      subscriptionToken: expected[0],
      cloudflareAccess: expected[1],
    });
  }
);

it("keeps available package versions when another manifest cannot be read", async () => {
  vi.mocked(readFile)
    .mockResolvedValueOnce('{"version":"1.2.3"}')
    .mockRejectedValueOnce(new Error("Missing engine package"));
  expect(await sourceVersions("/nonexistent-qa-snapshot-test")).toEqual({
    cli: "1.2.3",
    engine: "unknown",
    node: process.versions.node,
    commit: null,
    dirty: null,
  });
});

it.each(["{", "null", "{}", '{"version":22}', '{"version":""}'])(
  "records unknown for an invalid package manifest: %s",
  async (content) => {
    vi.mocked(readFile).mockResolvedValue(content);
    expect(await sourceVersions("/nonexistent-qa-snapshot-test")).toMatchObject({
      cli: "unknown",
      engine: "unknown",
    });
  }
);

it("writes v7 with independent agent placement and immutable target revisions", () => {
  const request = input();
  expect(captureExecutionSnapshot(request).schemaVersion).toBe(7);
  request.config.targets!.local.revision = "a".repeat(40);
  expect(captureExecutionSnapshot(request)).toMatchObject({
    schemaVersion: 7,
    target: { revision: "a".repeat(40) },
    declared: { agentAt: "host", modelAccess: "login" },
  });
});

it("keeps target revision alongside stage env access in v6", () => {
  const request = input();
  request.config.targets!.local.revision = "b".repeat(40);
  request.agentAt = "stage";
  request.placement = "e2b";
  request.modelAccess = "env";
  expect(captureExecutionSnapshot(request)).toMatchObject({
    schemaVersion: 7,
    target: { revision: "b".repeat(40) },
    declared: { agentAt: "stage", placement: "e2b", modelAccess: "env" },
  });
});

it("captures the effective USD limit before starting a local Pi healing run", () => {
  const request = input();
  request.plan.budget = { actions: 50, minutes: 3, usd: 1 };
  expect(captureExecutionSnapshot(request)).toMatchObject({
    schemaVersion: 7,
    effective: { budget: { actions: 50, minutes: 3, usd: 1 } },
  });
});

it("records configured heal identity separately in v6 and redacts its free-text model", () => {
  const request = input();
  request.config.heal = { runtime: "pi", model: "demo-secret-model" };
  request.systemSecrets = ["secret"];
  expect(captureExecutionSnapshot(request)).toMatchObject({
    schemaVersion: 7,
    declared: {
      runtime: "claude-code",
      modelAccess: "login",
      heal: { runtime: "pi", model: "demo-[redacted]-model", modelAccess: "env" },
    },
  });
});
