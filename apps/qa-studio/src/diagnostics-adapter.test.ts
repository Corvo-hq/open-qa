import { exec, execFile, spawn, execSync, execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LOCAL_CAPABILITIES, PRESENCE_KEYS } from "@corvo/qa-inspect/diagnostics";
import { DiagnosticsAdapter } from "./diagnostics-adapter";
vi.mock("node:child_process", () => ({
  exec: vi.fn(() => {
    throw new Error("Unexpected shell probe");
  }),
  execFile: vi.fn(() => {
    throw new Error("Unexpected process probe");
  }),
  spawn: vi.fn(() => {
    throw new Error("Unexpected process probe");
  }),
  execSync: vi.fn(() => {
    throw new Error("Unexpected shell probe");
  }),
  execFileSync: vi.fn(() => {
    throw new Error("Unexpected process probe");
  }),
  spawnSync: vi.fn(() => {
    throw new Error("Unexpected process probe");
  }),
}));
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "studio-diagnostics-"));
  roots.push(root);
  await writeFile(join(root, "config.yaml"), "projectId: demo\n");
  return { root, reader: new DiagnosticsAdapter(root, "demo") };
}
const context = { principal: "local-owner", projectId: "demo" } as const;
const summary = {
  schemaVersion: 1,
  source: "local-cli",
  projectId: "demo",
  target: "local",
  capturedAt: "2020-01-01T00:00:00.000Z",
  timeZone: "Asia/Taipei",
  checks: [{ id: "login", status: "passed", checkedAt: "2020-01-01T00:00:00.000Z" }],
  presence: [{ key: PRESENCE_KEYS[0], state: "set", value: "SECRET_SENTINEL", length: 10 }],
  supported: LOCAL_CAPABILITIES,
  secrets: "SECRET_SENTINEL",
};
it("returns Unknown presence without a summary and never executes probes or reads credentials", async () => {
  const { root, reader } = await fixture();
  await symlink("/unreadable/credentials", join(root, ".env.local"));
  const request = vi.spyOn(globalThis, "fetch");
  try {
    const result = await reader.diagnostics(context);
    expect(result.kind === "success" && result.data.state).toBe("missing");
    expect(
      result.kind === "success" && result.data.presence.every((item) => item.state === "unknown")
    ).toBe(true);
    expect(request).not.toHaveBeenCalled();
    for (const probe of [exec, execFile, spawn, execSync, execFileSync, spawnSync])
      expect(probe).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
});
it("retains old recorded results and strips all non-allowlisted fields", async () => {
  const { root, reader } = await fixture();
  await writeFile(join(root, "doctor-summary.json"), JSON.stringify(summary));
  const result = await reader.diagnostics(context);
  expect(result.kind === "success" && result.data.summary?.checks[0].status).toBe("passed");
  expect(result.kind === "success" && result.data.summary?.capturedAt).toBe(summary.capturedAt);
  expect(JSON.stringify(result)).not.toMatch(/SECRET_SENTINEL|length|secrets/);
});
it("isolates invalid, future, oversized and linked summaries and rejects foreign scopes", async () => {
  const { root, reader } = await fixture();
  await expect(reader.diagnostics({ ...context, projectId: "other" })).rejects.toThrow(
    "not accessible"
  );
  for (const raw of [
    "{SECRET_SENTINEL",
    "x".repeat(65537),
    JSON.stringify({ ...summary, projectId: "other" }),
  ]) {
    await writeFile(join(root, "doctor-summary.json"), raw);
    const result = await reader.diagnostics(context);
    expect(result.kind === "success" && result.data.state).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("SECRET_SENTINEL");
  }
  await writeFile(
    join(root, "doctor-summary.json"),
    JSON.stringify({ ...summary, schemaVersion: 2 })
  );
  expect(await reader.diagnostics(context)).toMatchObject({
    kind: "success",
    data: { state: "unsupported" },
  });
  await rm(join(root, "doctor-summary.json"));
  await symlink(join(root, "config.yaml"), join(root, "doctor-summary.json"));
  expect(await reader.diagnostics(context)).toMatchObject({
    kind: "success",
    data: { state: "unavailable" },
  });
});
