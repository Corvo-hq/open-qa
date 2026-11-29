import { posix } from "node:path";
import {
  replayAssetsSchema,
  replayIndexSchema,
  replayManifestSchema,
} from "@corvo/qa-engine/protocol";
import { sha256 } from "../../db/event-chunks";
import { objectPath } from "./client";

function validateReplay(files: ReadonlyMap<string, Uint8Array>) {
  function read(path: string) {
    objectPath(path);
    const data = files.get(path);
    if (!data) throw new Error("Incomplete replay snapshot");
    return data;
  }
  function json(path: string) {
    return JSON.parse(Buffer.from(read(path)).toString("utf8"));
  }
  const indexes = new Set(
    [...files.keys()].filter((path) => /^views\/[^/]+\/index\.json$/.test(path))
  );
  const resources = new Set<string>(
    [...files.keys()].filter((path) => path === "assets/index.json")
  );
  if (files.has("manifest.json")) {
    const manifest = replayManifestSchema.parse(json("manifest.json"));
    resources.add(manifest.assets);
    for (const view of manifest.views) indexes.add(view.index);
  }
  for (const path of indexes) {
    const index = replayIndexSchema.parse(json(path));
    const blocks = new Set(index.blocks.map((block) => block.path));
    for (const block of index.blocks) {
      objectPath(block.path);
      const data = read(`${posix.dirname(path)}/${block.path}`);
      if (data.length !== block.bytes || sha256(data) !== block.sha256)
        throw new Error("Replay block digest mismatch");
    }
    for (const checkpoint of [
      ...index.checkpoints,
      ...index.blocks.flatMap((b) => (b.checkpoint ? [b.checkpoint] : [])),
    ]) {
      if (!blocks.has(checkpoint.meta.block) || !blocks.has(checkpoint.snapshot.block))
        throw new Error("Incomplete replay checkpoint");
    }
  }
  for (const path of resources) {
    const assets = replayAssetsSchema.parse(json(path));
    for (const asset of Object.values(assets)) {
      const data = read(`assets/${asset.hash}`);
      if (data.length !== asset.bytes || sha256(data) !== asset.hash)
        throw new Error("Replay asset digest mismatch");
    }
  }
}

export function assertReplayComplete(files: ReadonlyMap<string, Uint8Array>) {
  try {
    validateReplay(files);
  } catch {
    // JSON/schema diagnostics may contain private artifact contents.
    throw new Error("Incomplete replay snapshot");
  }
}
