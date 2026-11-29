import { join } from "node:path";
import type { Response } from "playwright";
import { replayAssetsSchema, type ReplayAssets } from "@corvo/qa-engine/protocol";
import { StageError } from "./drivers";
import { sha256, writeAtomic } from "./replay-files";
import type { ReplayPrivacy } from "./replay-privacy";
import { ReplayWarnings } from "./replay-warnings";

const MAX_RESOURCE = 16 * 1024 * 1024;
const MAX_CACHE = 128 * 1024 * 1024;
export class ReplayAssetCache {
  readonly assets: ReplayAssets = {};
  readonly warnings = new ReplayWarnings();
  private readonly pending = new Set<Promise<void>>();
  private readonly queue: Response[] = [];
  private totalBytes = 0;
  private captures = 0;
  private entries = 0;
  private readonly hashes = new Set<string>();
  constructor(
    private readonly dir: string,
    private readonly privacy: ReplayPrivacy
  ) {}
  capture(response: Response) {
    if (!["stylesheet", "image", "font"].includes(response.request().resourceType())) return;
    if (++this.captures > 10000 || this.queue.length >= 64) {
      this.warnings.add("Resource capture queue limit exceeded");
      return;
    }
    this.queue.push(response);
    this.pump();
  }
  private pump() {
    while (
      this.queue.length &&
      this.pending.size < 4 &&
      this.totalBytes + (this.pending.size + 1) * MAX_RESOURCE <= MAX_CACHE
    ) {
      const response = this.queue.shift()!;
      const task = this.save(response).catch(() => {
        this.warnings.add(`Resource unavailable: ${this.privacy.url(response.url())}`);
      });
      this.pending.add(task);
      void task.finally(() => {
        this.pending.delete(task);
        this.pump();
      });
    }
    if (!this.pending.size && this.queue.length) {
      this.queue.length = 0;
      this.warnings.add("Resource cache budget exhausted");
    }
  }
  private async save(response: Response) {
    if (!response.ok()) throw new Error("Resource request failed");
    const length = Number(await response.headerValue("content-length"));
    if (length > MAX_RESOURCE) throw new Error("Resource exceeds cache limit");
    const header =
      (await response.headerValue("content-type"))?.split(";")[0]?.trim().toLowerCase() || "";
    const mime = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(header)
      ? header
      : "application/octet-stream";
    // Playwright exposes buffered bodies only. Reserve MAX_RESOURCE per in-flight
    // response, including unknown-length responses, before starting the read.
    let body = await response.body();
    if (body.length > MAX_RESOURCE || this.totalBytes + body.length > MAX_CACHE)
      throw new Error("Resource exceeds cache limit");
    if (mime === "text/css" || mime === "image/svg+xml")
      body = Buffer.from(this.privacy.text(body.toString()));
    const hash = sha256(body);
    const address = new URL(response.url());
    address.username = "";
    address.password = "";
    address.hash = "";
    const url = this.privacy.text(address.href);
    if (!this.assets[url] && this.entries >= 4096) throw new Error("Resource index limit exceeded");
    if (!this.hashes.has(hash)) {
      writeAtomic(join(this.dir, "assets", hash), body);
      this.totalBytes += body.length;
      this.hashes.add(hash);
    }
    if (!this.assets[url]) this.entries++;
    this.assets[url] = { hash, mime, bytes: body.length };
  }
  async flush() {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          while (this.pending.size) await Promise.all([...this.pending]);
        })(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.queue.length = 0;
            this.warnings.add("Resource reads timed out; unfinished resources omitted");
            resolve();
          }, 5000);
        }),
      ]);
      const valid: ReplayAssets = {};
      for (const [url, asset] of Object.entries(this.assets)) {
        const parsed = replayAssetsSchema.safeParse({ [url]: asset });
        if (parsed.success) Object.assign(valid, parsed.data);
        else this.warnings.add("Invalid resource omitted");
      }
      writeAtomic(join(this.dir, "assets/index.json"), JSON.stringify(valid));
    } catch (cause) {
      throw new StageError(500, "recording_failed", "Could not save replay asset index", { cause });
    } finally {
      clearTimeout(timer);
    }
  }
}
