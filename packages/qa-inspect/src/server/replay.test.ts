import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { ReplayReader } from "./replay";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(
  raw = JSON.stringify({
    seq: 1,
    t: 0,
    view: "web",
    event: { type: 4, timestamp: 100, data: {} },
  }) + "\n"
) {
  const root = await mkdtemp(join(tmpdir(), "qa-inspect-replay-"));
  roots.push(root);
  await mkdir(join(root, "views/web"), { recursive: true });
  const bytes = gzipSync(raw);
  const block = {
    path: "000001.ndjson.gz",
    bytes: bytes.length,
    rawBytes: Buffer.byteLength(raw),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    seq: { first: 1, last: 1 },
    t: { first: 0, last: 0 },
    timestamp: { first: 100, last: 100 },
    checkpoint: null,
  };
  const index = {
    schemaVersion: 1,
    view: "web",
    calibrations: [],
    checkpoints: [],
    blocks: [block, { ...block, path: "000002.ndjson.gz" }],
  };
  await writeFile(join(root, "views/web/index.json"), JSON.stringify(index));
  const view = {
    view: "web",
    index: "views/web/index.json",
    browser: "chromium",
    viewport: { width: 390, height: 844 },
    segments: [],
  };
  await writeFile(
    join(root, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      format: "rrweb",
      recorder: { name: "@rrweb/record", version: "2.1.7" },
      player: { name: "@rrweb/replay", version: "2.1.7" },
      assets: "assets/index.json",
      warnings: [],
      views: [view, { ...view, view: "missing", index: "views/missing/index.json" }],
    })
  );
  await writeFile(join(root, "views/web/000001.ndjson.gz"), bytes);
  return { reader: new ReplayReader(root), root, block, index };
}
it("reads only the selected view index and requested chunk", async () => {
  const { reader } = await fixture();
  expect((await reader.manifest())?.views).toHaveLength(2);
  expect((await reader.index("web")).index.blocks).toHaveLength(2);
  expect(await reader.block("web", "000001.ndjson.gz")).toMatchObject([{ seq: 1 }]);
  await expect(reader.block("web", "000002.ndjson.gz")).rejects.toThrow(
    "Could not read replay block"
  );
});
it.each(["corrupt", "hash", "raw size", "oversize", "traversal"])(
  "rejects %s chunks with a safe error",
  async (kind) => {
    const { reader, root, index, block } = await fixture(
      kind === "corrupt" ? "SECRET_SENTINEL\n" : undefined
    );
    if (kind === "hash") block.sha256 = "0".repeat(64);
    if (kind === "raw size") block.rawBytes++;
    if (kind === "oversize") block.rawBytes = 32 * 1024 * 1024 + 1;
    if (kind === "traversal") block.path = "../private-config.json";
    await writeFile(join(root, "views/web/index.json"), JSON.stringify(index));
    try {
      await reader.block("web", block.path);
      expect.fail("Expected a safe read failure");
    } catch (error) {
      expect(String(error)).toContain("Could not read replay block");
      expect(String(error)).not.toContain("SECRET_SENTINEL");
      expect(error).not.toHaveProperty("cause");
    }
  }
);

it("pins one manifest and index snapshot across block reads", async () => {
  const { reader, root } = await fixture();
  const selected = await reader.index("web");
  await writeFile(join(root, "manifest.json"), "corrupt");
  await writeFile(join(root, "views/web/index.json"), "corrupt");
  expect(await reader.index("web")).toBe(selected);
  expect(await reader.block("web", "000001.ndjson.gz")).toMatchObject([{ seq: 1 }]);
  await expect(new ReplayReader(root).index("web")).rejects.toThrow("Could not read replay index");
});
