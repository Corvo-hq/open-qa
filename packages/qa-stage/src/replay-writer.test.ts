import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { replayIndexSchema, replayEventSchema } from "@corvo/qa-engine/protocol";
import { ReplayWriter } from "./replay-writer";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
it("preserves timestamps and receipt time, rotating with restorable checkpoint pointers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-writer-"));
  dirs.push(dir);
  const writer = new ReplayWriter(dir, "alice.web", { maxBytes: 180 });
  writer.calibrate("first", 1700000000000, 10);
  writer.append(
    [
      { type: 4, timestamp: 1700000000001, data: { href: "https://example.com" } },
      { type: 2, timestamp: 1700000000002, data: {} },
    ],
    20
  );
  writer.append(
    [{ type: 3, timestamp: 1700000000030, data: { source: 1, positions: [{ x: 10, y: 20 }] } }],
    60
  );
  writer.flush();
  writer.calibrate("next", 1700000001000, 1010);
  writer.append(
    [
      { type: 4, timestamp: 1700000001001, data: {} },
      { type: 2, timestamp: 1700000001002, data: {} },
    ],
    1020
  );
  writer.flush();
  const index = replayIndexSchema.parse(JSON.parse(await readFile(join(dir, writer.path), "utf8")));
  expect(index.calibrations).toEqual([
    { document: "first", seq: 1, browserTime: 1700000000000, t: 10 },
    { document: "next", seq: 4, browserTime: 1700000001000, t: 1010 },
  ]);
  const rows = [];
  for (const block of index.blocks) {
    const compressed = await readFile(join(dir, "views/alice.web", block.path));
    expect(compressed.byteLength).toBe(block.bytes);
    expect(createHash("sha256").update(compressed).digest("hex")).toBe(block.sha256);
    const raw = gunzipSync(compressed);
    expect(raw.byteLength).toBe(block.rawBytes);
    rows.push(
      ...raw
        .toString()
        .trim()
        .split("\n")
        .map((line) => replayEventSchema.parse(JSON.parse(line)))
    );
  }
  expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(rows.slice(0, 2).map((row) => row.t)).toEqual([20, 20]);
  expect(rows[2]?.event.timestamp).toBe(1700000000030);
  expect(index.checkpoints).toHaveLength(2);
  expect(index.blocks.find((block) => block.seq.first === 3)?.checkpoint?.snapshot.seq).toBe(2);
  expect(index.checkpoints[1]?.meta.seq).toBe(4);
});
