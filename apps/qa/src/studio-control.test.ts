import { randomUUID, createHash } from "node:crypto";
import { chmod, mkdtemp, writeFile, readFile, unlink, rm, symlink } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { listenStudio, acquireStudioLock } from "./studio-control";
import { FileRunStore } from "./adapters/file-run-store";

function post(path: string, input: object) {
  return new Promise<{ status: number; data: Record<string, string> }>((resolve, reject) => {
    const req = request({ method: "POST", socketPath: path, path: "/" }, (res) => {
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.once("end", () => resolve({ status: res.statusCode!, data: JSON.parse(text) }));
    });
    req.once("error", reject);
    req.end(JSON.stringify(input));
  });
}
it("binds confirmation to revisions and estimate, serializes two launchers and deduplicates Start", async () => {
  const root = await mkdtemp(join(tmpdir(), "studio-control-test-"));
  const first = await listenStudio(root),
    second = await listenStudio(root);
  const src = "test.flow.yaml",
    config =
      "projectId: demo\nconfirmAbove: {actions: 1}\ntargets:\n  local: { url: 'http://localhost', allow: [localhost] }\n  prod: { url: 'http://localhost', allow: [localhost] }\n";
  const flow =
    "key: sample\nname: Example\nstory: Look at a synthetic page\nactors: { reader: { views: [web] } }\nviews: {web: {surface: testapp}}\nsteps: [{do: Read the page}]\n";
  const review = {
    action: "review",
    project: "demo",
    target: "local",
    source: src,
    flowId: createHash("sha256").update("sample").digest("hex"),
  };
  const start = (ticket: string, accepted = false) => ({
    action: "start",
    ticket,
    accepted,
    key: randomUUID(),
  });
  try {
    await writeFile(join(root, "config.yaml"), config);
    await writeFile(join(root, src), flow);
    expect((await post(first.path, { ...review, target: "prod" })).status).toBe(403);
    expect((await post(first.path, { ...review, source: "../test.flow.yaml" })).status).toBe(400);
    await symlink(src, join(root, "linked.flow.yaml"));
    expect((await post(first.path, { ...review, source: "linked.flow.yaml" })).status).toBe(400);
    const old = await post(first.path, review);
    expect(old.status).toBe(200);
    await writeFile(join(root, "_suite.yaml"), "budget: {actions: 12}\n");
    expect((await post(first.path, start(old.data.ticket))).data.error).toContain(
      "Configuration changed"
    );
    vi.spyOn(FileRunStore.prototype, "recentUsage").mockResolvedValue([
      { actions: 20, minutes: 1, inputTokens: 0, outputTokens: 0 },
    ]);
    const costly = await post(first.path, review);
    expect(costly.data.prompt).toContain("threshold");
    expect((await post(first.path, start(costly.data.ticket))).status).toBe(400);
    const a = start((await post(first.path, review)).data.ticket, true);
    const b = start((await post(second.path, review)).data.ticket, true);
    const [one, retry] = await Promise.all([post(first.path, a), post(first.path, a)]);
    expect(one.status).toBe(200);
    expect(retry.data.runId).toBe(one.data.runId);
    const conflict = await post(second.path, b);
    expect(conflict.status).toBe(409);
    expect(conflict.data.error).toContain(join(root, ".studio-run.lock"));
    expect(conflict.data.runId).toBe(one.data.runId);
    expect((await post(second.path, { action: "stop", runId: one.data.runId })).status).toBe(404);
    expect((await post(first.path, { action: "stop", runId: one.data.runId })).data.state).toBe(
      "stopping"
    );
    await vi.waitFor(
      async () => {
        const status = await post(first.path, { action: "status", runId: one.data.runId });
        expect(status.data.state).toBe("failed");
        expect(status.data.reason).toContain("unsupported local view surface");
        expect(status.data.reason).not.toContain("testapp");
      },
      { timeout: 15000 }
    );
  } finally {
    vi.restoreAllMocks();
    await Promise.all([first.close(), second.close()]);
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it("keeps the replacement owner's lock when an earlier worker exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "studio-lock-test-"));
  const lock = join(root, ".studio-run.lock");
  try {
    const releaseFirst = await acquireStudioLock(root, "run_" + randomUUID());
    await unlink(lock);
    const next = "run_" + randomUUID();
    const releaseNext = await acquireStudioLock(root, next);
    await releaseFirst();
    expect(await readFile(lock, "utf8")).toBe(next);
    await releaseNext();
    await expect(readFile(lock)).rejects.toMatchObject({ code: "ENOENT" });
    await releaseNext();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("returns safe, actionable model errors in the Studio review response", async () => {
  const root = await mkdtemp(join(tmpdir(), "studio-model-review-"));
  const studio = await listenStudio(root);
  const flow =
    "key: smoke\nname: Smoke\nstory: Read the page\nactors: {reader: {views: [web]}}\nviews: {web: {surface: web}}\nsteps: [{do: Read}]\n";
  const source = "test.flow.yaml";
  const review = {
    action: "review",
    project: "demo",
    target: "local",
    source,
    flowId: createHash("sha256").update("smoke").digest("hex"),
  };
  const file = join(root, ".env");
  try {
    await writeFile(
      join(root, "config.yaml"),
      "projectId: demo\ntargets: {local: {url: 'http://localhost', allow: [localhost]}}\n"
    );
    await writeFile(
      join(root, source),
      flow + "modelSettings: {provider: openai, auth: api-key, keyEnv: QA_STUDIO_TEST_MISSING}\n"
    );
    expect((await post(studio.path, review)).data.error).toContain(
      `Set QA_STUDIO_TEST_MISSING in ${file}`
    );
    await writeFile(join(root, source), flow + "modelSettings: {provider: openai, model: opus}\n");
    expect((await post(studio.path, review)).data.error).toContain(
      "does not belong to the openai provider"
    );
    const configFile = join(root, "config.yaml");
    const base = await readFile(configFile, "utf8");
    for (const [config, actor, reason] of [
      [
        "reviewer: {localModel: {openai: opus}}",
        "gpt-5.6-sol",
        "config.yaml reviewer.localModel.openai",
      ],
      ["", "gpt-unknown-actor", "Flow smoke actor"],
      ["heal: {model: gpt-unknown-heal}", "gpt-5.6-sol", "config.yaml heal.model"],
    ]) {
      await writeFile(configFile, base + config);
      await writeFile(
        join(root, source),
        flow + `modelSettings: {provider: openai, model: ${actor}}\n`
      );
      expect((await post(studio.path, review)).data.error).toContain(reason);
    }
    await writeFile(configFile, base + "heal: {model: opus}");
    await writeFile(file, "OPENAI_API_KEY=sk-proj-synthetic-only", { mode: 0o600 });
    await writeFile(
      join(root, source),
      flow + "modelSettings: {provider: openai, auth: api-key, model: custom-api-id}\n"
    );
    expect((await post(studio.path, review)).status).toBe(200);
    await writeFile(file, "ANTHROPIC_API_KEY=synthetic-private-value");
    await chmod(file, 0o644);
    const denied = await post(studio.path, review);
    expect(denied.status).toBe(400);
    expect(denied.data.error).toContain("chmod 600");
    expect(JSON.stringify(denied)).not.toContain("synthetic-private-value");
  } finally {
    await studio.close();
    await rm(root, { recursive: true, force: true });
  }
});
