import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SignedArtifactSnapshots } from "./signed-artifacts";
async function uploadSignedArtifacts(
  root: string,
  urls: Record<string, string>,
  signal: AbortSignal,
  send: typeof fetch
) {
  const snapshots = new SignedArtifactSnapshots();
  const prepared = snapshots.prepare(root);
  return (await snapshots.upload(prepared.snapshot, urls, signal, send)).artifacts;
}
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "signed-artifacts-"));
  roots.push(root);
  await mkdir(join(root, "views/v"), { recursive: true });
  await writeFile(join(root, "views/v/000001.ndjson.gz"), "replay");
  await writeFile(join(root, "stage.json"), "private");
  return root;
}
const signed =
  "https://storage.googleapis.com/fake-bucket/open-qa-runs/p/b/r/s/views/v/000001.ndjson.gz?X-Goog-Signature=private";
it("rejects symlink artifacts before issuing PUTs", async () => {
  const root = await fixture();
  await symlink(join(root, "stage.json"), join(root, "views/v/private.json"));
  const send = vi.fn<typeof fetch>();
  await expect(uploadSignedArtifacts(root, {}, new AbortController().signal, send)).rejects.toThrow(
    "Invalid signed artifact inventory"
  );
  expect(send).not.toHaveBeenCalled();
});
it.each(["open-qa-runs", "open-qa-runs"])(
  "uploads only explicitly selected public files in %s with create-only/no-store headers",
  async (namespace) => {
    const root = await fixture();
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    const result = await uploadSignedArtifacts(
      root,
      { "views/v/000001.ndjson.gz": signed.replace("open-qa-runs", namespace) },
      new AbortController().signal,
      send
    );
    expect(result).toEqual([
      { path: "views/v/000001.ndjson.gz", bytes: 6, contentType: "application/gzip" },
    ]);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[1]).toMatchObject({
      method: "PUT",
      redirect: "error",
      headers: {
        "Content-Type": "application/octet-stream",
        "Cache-Control": "private, no-store",
        "x-goog-if-generation-match": "0",
      },
    });
    expect(await uploadSignedArtifacts(root, {}, new AbortController().signal, send)).toEqual(
      result
    );
    expect(send).toHaveBeenCalledOnce();
  }
);
it.each(["stage.json", "../stage.json", "views/../stage.json", "views/v/missing.gz"])(
  "rejects unsafe or missing artifact %s before HTTP",
  async (path) => {
    const send = vi.fn<typeof fetch>();
    await expect(
      uploadSignedArtifacts(await fixture(), { [path]: signed }, new AbortController().signal, send)
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  }
);
it.each([
  "http://storage.googleapis.com/b/x",
  "https://example.test/x",
  "https://storage.googleapis.com@127.0.0.1/x",
])("rejects non-GCS destinations %s", async (url) => {
  const send = vi.fn<typeof fetch>();
  await expect(
    uploadSignedArtifacts(
      await fixture(),
      { "views/v/000001.ndjson.gz": url },
      new AbortController().signal,
      send
    )
  ).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});
it.each([403, 404, 500])(
  "bounds HTTP %s failure, without leaking signed URLs or response bodies",
  async (status) => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response("private", { status }));
    await expect(
      uploadSignedArtifacts(
        await fixture(),
        { "views/v/000001.ndjson.gz": signed },
        new AbortController().signal,
        send
      )
    ).rejects.toMatchObject({ message: "Signed artifact upload failed" });
    expect(send).toHaveBeenCalledOnce();
  }
);
it("allows create-only retries and suppresses transport errors containing signed URLs", async () => {
  const root = await fixture();
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 412 }));
  expect(
    await uploadSignedArtifacts(
      root,
      { "views/v/000001.ndjson.gz": signed },
      new AbortController().signal,
      send
    )
  ).toHaveLength(1);
  send.mockRejectedValue(new Error(signed));
  await expect(
    uploadSignedArtifacts(
      root,
      { "views/v/000001.ndjson.gz": signed },
      new AbortController().signal,
      send
    )
  ).rejects.toThrow("Signed artifact upload failed");
});

it("requires a live handle and the entire frozen inventory before sending any PUT", async () => {
  const snapshots = new SignedArtifactSnapshots();
  const root = await fixture();
  await writeFile(join(root, "manifest.json"), "{}");
  const first = snapshots.prepare(root);
  const send = vi.fn<typeof fetch>();
  const urls = { "views/v/000001.ndjson.gz": signed };
  await expect(
    snapshots.upload(undefined, urls, new AbortController().signal, send)
  ).rejects.toThrow("snapshot unavailable");
  await expect(
    snapshots.upload(first.snapshot, urls, new AbortController().signal, send)
  ).rejects.toThrow("inventory");
  const second = snapshots.prepare(root);
  expect(second.snapshot).not.toBe(first.snapshot);
  await expect(
    snapshots.upload(first.snapshot, {}, new AbortController().signal, send)
  ).rejects.toThrow("snapshot unavailable");
  snapshots.clear();
  await expect(
    snapshots.upload(second.snapshot, {}, new AbortController().signal, send)
  ).rejects.toThrow("snapshot unavailable");
  expect(send).not.toHaveBeenCalled();
});
