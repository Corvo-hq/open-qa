import type { GetSignedUrlConfig } from "@google-cloud/storage";
import type { GcsClient } from "../client";

export class FakeGcs implements GcsClient {
  readonly data = new Map<string, Uint8Array>();
  readonly signed: { key: string; options: GetSignedUrlConfig }[] = [];
  afterWrite?: () => Promise<void>;
  async write(key: string, data: Uint8Array) {
    if (this.data.has(key)) throw Object.assign(new Error("precondition"), { code: 412 });
    this.data.set(key, data.slice());
    await this.afterWrite?.();
  }
  async read(key: string) {
    const data = this.data.get(key);
    if (!data) throw Object.assign(new Error("not found"), { code: 404 });
    return data.slice();
  }
  async remove(key: string) {
    this.data.delete(key);
  }
  async sign(key: string, options: GetSignedUrlConfig) {
    this.signed.push({ key, options });
    return `https://storage.googleapis.com/fake-bucket/${key}?X-Goog-Signature=fake`;
  }
  async *list(prefix: string) {
    for (const key of [...this.data.keys()]) if (key.startsWith(prefix)) yield key;
  }
  async erase(key: string) {
    this.data.set(key, new Uint8Array());
  }
}
