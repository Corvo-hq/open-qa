import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  replayEventSchema,
  replayIndexSchema,
  type ReplayEvent,
  type ReplayIndex,
  type ReplayCheckpoint,
  type RrwebEvent,
} from "@corvo/qa-engine/protocol";
import { sha256, viewDirectory, writeAtomic } from "./replay-files";

export class ReplayWriter {
  readonly path: string;
  readonly index: ReplayIndex;
  private rows: ReplayEvent[] = [];
  private lines: string[] = [];
  private bytes = 0;
  private sequence = 0;
  private meta: ReplayCheckpoint["meta"] | undefined;
  private checkpoint: ReplayCheckpoint | null = null;
  private blockCheckpoint: ReplayCheckpoint | null = null;

  constructor(
    private readonly dir: string,
    readonly view: string,
    private readonly options = { maxBytes: 1024 * 1024 }
  ) {
    this.path = `${viewDirectory(view)}/index.json`;
    this.index = { schemaVersion: 1, view, calibrations: [], checkpoints: [], blocks: [] };
    this.persist();
  }
  get seq() {
    return this.sequence;
  }
  calibrate(document: string, browserTime: number, t: number) {
    this.index.calibrations.push({ document, browserTime, t, seq: this.sequence + 1 });
    this.meta = undefined;
    this.checkpoint = null;
    this.persist();
  }
  append(events: readonly RrwebEvent[], t: number) {
    for (const event of events) {
      const row = replayEventSchema.parse({ seq: this.sequence + 1, t, view: this.view, event });
      const line = `${JSON.stringify(row)}\n`;
      const size = Buffer.byteLength(line);
      if (this.bytes && this.bytes + size > this.options.maxBytes) this.flush();
      const pointer = { block: this.blockName(), seq: row.seq };
      if (event.type === 4) this.meta = pointer;
      if (event.type === 2 && this.meta) {
        this.checkpoint = { meta: { ...this.meta }, snapshot: pointer };
        this.index.checkpoints.push(this.checkpoint);
        this.blockCheckpoint ??= this.checkpoint;
      }
      if (!this.rows.length) this.blockCheckpoint = this.checkpoint;
      this.sequence = row.seq;
      this.rows.push(row);
      this.lines.push(line);
      this.bytes += size;
      if (this.bytes >= this.options.maxBytes) this.flush();
    }
  }
  flush() {
    if (!this.rows.length) return;
    const first = this.rows[0]!;
    const last = this.rows.at(-1)!;
    const raw = this.lines.join("");
    const compressed = gzipSync(raw);
    const path = this.blockName();
    writeAtomic(join(this.dir, viewDirectory(this.view), path), compressed);
    this.index.blocks.push({
      path,
      seq: { first: first.seq, last: last.seq },
      timestamp: { first: first.event.timestamp, last: last.event.timestamp },
      t: { first: first.t, last: last.t },
      bytes: compressed.byteLength,
      rawBytes: this.bytes,
      sha256: sha256(compressed),
      checkpoint: this.blockCheckpoint,
    });
    this.rows = [];
    this.lines = [];
    this.bytes = 0;
    this.persist();
  }
  private blockName() {
    return `${String(this.index.blocks.length + 1).padStart(6, "0")}.ndjson.gz`;
  }
  private persist() {
    writeAtomic(join(this.dir, this.path), JSON.stringify(replayIndexSchema.parse(this.index)));
  }
}
