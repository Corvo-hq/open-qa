import { mkdtemp, readFile, rm, symlink, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { FlushArtifactsResponse } from "@corvo/qa-engine/protocol";
import { HttpStageClient } from "../http-stage-client";
import { attachE2bArtifacts } from "./e2b-artifacts";
import { exportDirectory, type QaSandbox } from "./e2b-client";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(paths = ["manifest.json", "views/web/rrweb.json", "events.ndjson"]) {
  const root = await mkdtemp(join(tmpdir(), "qa-e2b-artifacts-"));
  roots.push(root);
  const sandbox: QaSandbox = {
    id: "sandbox",
    endpoint: "https://stage.invalid",
    start: vi.fn(),
    kill: vi.fn(),
    setTimeout: vi.fn(async () => {}),
    read: vi.fn(
      async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from("{}"));
            controller.close();
          },
        })
    ),
  };
  const client = new HttpStageClient({ endpoint: sandbox.endpoint, conductorToken: "token" });
  const flush = vi.fn(
    async (): Promise<FlushArtifactsResponse> => ({
      snapshot: "frozen-stage-handle",
      artifacts: paths.map((path) => ({ path, bytes: 2, contentType: "application/json" })),
    })
  );
  client.flushArtifacts = flush;
  attachE2bArtifacts(client, sandbox);
  return {
    root,
    sandbox,
    client,
    flush,
    request: { destination: { type: "directory" as const, path: join(root, "stage") } },
  };
}
it("forwards signed uploads and inventory directly without downloading sandbox files", async () => {
  const f = await fixture();
  const signal = new AbortController().signal;
  const inventories: Record<string, string>[] = [
    {},
    { "manifest.json": "https://storage.googleapis.com/fake/signed" },
  ];
  for (const urls of inventories) {
    const request = {
      destination: {
        type: "signed-urls" as const,
        urls,
        ...(Object.keys(urls).length ? { snapshot: "frozen-stage-handle" } : {}),
      },
    };
    const result = await f.client.flushArtifacts(request, signal);
    expect(result.artifacts).toHaveLength(3);
    expect(result.snapshot).toBe("frozen-stage-handle");
    expect(f.flush).toHaveBeenCalledWith(request, signal);
  }
  expect(f.sandbox.read).not.toHaveBeenCalled();
});
it("exports remotely and downloads rrweb artifacts into the local report directory", async () => {
  const f = await fixture();
  await f.client.flushArtifacts(f.request);
  expect(f.flush).toHaveBeenCalledWith(
    { destination: { type: "directory", path: exportDirectory } },
    expect.any(AbortSignal)
  );
  expect(await readFile(join(f.root, "stage/views/web/rrweb.json"), "utf8")).toBe("{}");
  expect(f.sandbox.read).toHaveBeenCalledWith(
    `${exportDirectory}/manifest.json`,
    expect.any(AbortSignal)
  );
});
it.each([
  "../secret",
  "views/../../secret",
  "/absolute",
  "views/./file",
  "views//file",
  "views/evil\\file",
  "config.json",
])("rejects unsafe export %s before downloading", async (path) => {
  const f = await fixture([path]);
  await expect(f.client.flushArtifacts(f.request)).rejects.toThrow("QA_E2B_ARTIFACT_INVALID");
  expect(f.sandbox.read).not.toHaveBeenCalled();
});
it("rejects duplicate files and oversized declared files", async () => {
  const f = await fixture(["manifest.json", "manifest.json"]);
  await expect(f.client.flushArtifacts(f.request)).rejects.toThrow("QA_E2B_ARTIFACT_INVALID");
  f.flush.mockResolvedValueOnce({
    artifacts: [
      { path: "manifest.json", bytes: 65 * 1024 * 1024, contentType: "application/json" },
    ],
  });
  await expect(f.client.flushArtifacts(f.request)).rejects.toThrow("QA_E2B_ARTIFACT_INVALID");
});
it("rejects truncated and oversized streams without committing the file", async () => {
  const f = await fixture(["manifest.json"]);
  for (const value of ["{", "{}too much"]) {
    vi.mocked(f.sandbox.read).mockResolvedValueOnce(
      new ReadableStream({
        start(c) {
          c.enqueue(Buffer.from(value));
          c.close();
        },
      })
    );
    await expect(f.client.flushArtifacts(f.request)).rejects.toThrow("QA_E2B_ARTIFACT_FAILED");
    await expect(readFile(join(f.root, "stage/manifest.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
});
it("refuses symlinked nested output directories", async () => {
  const f = await fixture(["views/web/rrweb.json"]);
  await mkdir(join(f.root, "stage"));
  await mkdir(join(f.root, "outside"));
  await mkdir(join(f.root, "outside/web"));
  await symlink(join(f.root, "outside"), join(f.root, "stage/views"));
  await expect(f.client.flushArtifacts(f.request)).rejects.toThrow("symbolic links");
  await expect(readFile(join(f.root, "outside/web/rrweb.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});
it("cancels a stalled download when the run is aborted", async () => {
  const f = await fixture(["manifest.json"]);
  const cancel = vi.fn();
  vi.mocked(f.sandbox.read).mockResolvedValueOnce(new ReadableStream({ cancel }));
  const signal = new AbortController();
  const pending = f.client.flushArtifacts(f.request, signal.signal);
  const assertion = expect(pending).rejects.toThrow("QA_E2B_ARTIFACT_FAILED");
  await vi.waitFor(() => expect(f.sandbox.read).toHaveBeenCalled());
  signal.abort();
  await assertion;
  expect(cancel).toHaveBeenCalledOnce();
});
