import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  replayManifestSchema,
  replayIndexSchema,
  replayEventSchema,
  replayAssetsSchema,
} from "@corvo/qa-engine/protocol";
import { hasCode, ArtifactReader } from "./files";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export class ReplayReader {
  private readonly files: ArtifactReader;
  private manifestSnapshot?: ReturnType<ReplayReader["readManifest"]>;
  private readonly indices = new Map<string, ReturnType<ReplayReader["readIndex"]>>();
  constructor(
    root: string,
    private readonly prefix = ""
  ) {
    this.files = new ArtifactReader(root);
  }
  private read(path: string, maxBytes?: number) {
    return this.files.read(`${this.prefix}${path}`, maxBytes);
  }
  manifest() {
    return (this.manifestSnapshot ??= this.readManifest());
  }
  private async readManifest() {
    try {
      return replayManifestSchema.parse(
        JSON.parse((await this.read("manifest.json", 1024 * 1024)).toString("utf8"))
      );
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      // Never attach parser errors: malformed data can contain credentials.
      // eslint-disable-next-line preserve-caught-error -- Parser causes may expose credentials from the artifact.
      throw new Error("Could not read replay manifest");
    }
  }
  index(viewId: string) {
    let snapshot = this.indices.get(viewId);
    if (!snapshot) {
      snapshot = this.readIndex(viewId);
      this.indices.set(viewId, snapshot);
    }
    return snapshot;
  }
  private async readIndex(viewId: string) {
    try {
      const view = (await this.manifest())?.views.find((view) => view.view === viewId);
      if (!view || !/^views\/[^/]+\/index\.json$/.test(view.index)) throw new Error();
      const index = replayIndexSchema.parse(
        JSON.parse((await this.read(view.index, 4 * 1024 * 1024)).toString("utf8"))
      );
      if (index.view !== viewId) throw new Error();
      return { view, index };
    } catch {
      throw new Error("Could not read replay index");
    }
  }
  async block(viewId: string, path: string) {
    try {
      const { view, index } = await this.index(viewId);
      const block = index.blocks.find((block) => block.path === path);
      if (!block || block.rawBytes > 32 * 1024 * 1024 || !/^\d+\.ndjson\.gz$/.test(path))
        throw new Error();
      const bytes = await this.read(`${dirname(view.index)}/${path}`);
      if (bytes.length !== block.bytes || hash(bytes) !== block.sha256) throw new Error();
      const raw = gunzipSync(bytes, {
        maxOutputLength: Math.min(block.rawBytes + 1, 32 * 1024 * 1024),
      });
      if (raw.length !== block.rawBytes) throw new Error();
      return raw
        .toString("utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const row = replayEventSchema.parse(JSON.parse(line));
          if (row.view !== viewId || row.seq < block.seq.first || row.seq > block.seq.last)
            throw new Error();
          return row;
        });
    } catch {
      throw new Error("Could not read replay block integrity or size");
    }
  }
  async assets() {
    try {
      const manifest = await this.manifest();
      if (!manifest || manifest.assets !== "assets/index.json") throw new Error();
      return replayAssetsSchema.parse(
        JSON.parse((await this.read(manifest.assets, 4 * 1024 * 1024)).toString("utf8"))
      );
    } catch {
      throw new Error("Could not read replay assets");
    }
  }
}
