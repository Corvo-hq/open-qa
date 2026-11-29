import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { assertPostgresText } from "./database";
import { parseRunEvent, type RunEvent } from "@corvo/qa-engine/protocol";

// GCS implements create-only writes (generationMatch=0), exact reads and idempotent delete in #1038.
export interface EventObjects {
  putImmutable(key: string, data: Uint8Array): Promise<void>;
  read(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
}
export interface ChunkRow {
  id: string;
  run_id: string;
  object_key: string;
  sha256: string;
  count: number;
  bytes: number;
  first_seq: string;
  last_seq: string;
  first_t: number;
  last_t: number;
  state: string;
}
export function sha256(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, v]) => [key, canonical(v)])
    );
  return value;
}
export function encodeEvents(input: readonly RunEvent[]) {
  const events = input.map((e) => parseRunEvent(e, "Run log"));
  assertPostgresText(events);
  let lastSeq = 0,
    lastT = 0;
  for (const e of events) {
    if (!Number.isSafeInteger(e.seq) || e.seq <= lastSeq)
      throw new Error("Event sequence must increase");
    if (e.t < lastT) throw new Error("Event time must not decrease");
    lastSeq = e.seq;
    lastT = e.t;
  }
  const data = Buffer.from(events.map((e) => JSON.stringify(canonical(e)) + "\n").join(""));
  if (data.length > 4 * 1024 * 1024 || events.length > 10_000)
    throw new Error("Event chunk exceeds upload limit");
  return { events, data, hash: sha256(data) };
}
export async function readChunk(objects: EventObjects, chunk: ChunkRow): Promise<RunEvent[]> {
  const data = await objects.read(chunk.object_key);
  if (data.byteLength !== chunk.bytes || sha256(data) !== chunk.sha256)
    throw new Error("Event chunk integrity check failed");
  const events = data.length
    ? Buffer.from(data)
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => parseRunEvent(JSON.parse(line), "Run log"))
    : [];
  let seq = 0,
    t = 0;
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= seq || event.t < t)
      throw new Error("Event chunk integrity check failed");
    seq = event.seq;
    t = event.t;
  }
  if (
    events.length !== chunk.count ||
    events[0]?.seq !== Number(chunk.first_seq) ||
    events.at(-1)?.seq !== Number(chunk.last_seq) ||
    events[0]?.t !== chunk.first_t ||
    events.at(-1)?.t !== chunk.last_t
  )
    throw new Error("Event chunk integrity check failed");
  return events;
}
export async function insertEventIndex(
  client: PoolClient,
  project: string,
  runId: string,
  chunkId: string,
  events: readonly RunEvent[]
) {
  await client.query(
    `INSERT INTO qa.events(project_id,run_id,seq,t,kind,actor,step,chunk_id,"offset")
    SELECT $1,$2,seq,t,kind,actor,step,$3,pos FROM jsonb_to_recordset($4::jsonb)
    AS e(seq bigint,t double precision,kind text,actor text,step text,pos integer)`,
    [
      project,
      runId,
      chunkId,
      JSON.stringify(
        events.map((e, pos) => ({
          seq: e.seq,
          t: e.t,
          kind: e.kind,
          actor: e.actor,
          step: e.step,
          pos,
        }))
      ),
    ]
  );
}
