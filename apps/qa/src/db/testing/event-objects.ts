import type { EventObjects } from "../event-chunks";
export class MemoryEventObjects implements EventObjects {
  readonly data = new Map<string, Uint8Array>();
  afterPut?: () => Promise<void>;
  failRemove = false;
  async putImmutable(key: string, data: Uint8Array) {
    const existing = this.data.get(key);
    if (existing && !Buffer.from(existing).equals(Buffer.from(data)))
      throw new Error("Object content conflict");
    this.data.set(key, data.slice());
    await this.afterPut?.();
  }
  async read(key: string) {
    const data = this.data.get(key);
    if (!data) throw new Error("Object missing");
    return data.slice();
  }
  async remove(key: string) {
    if (this.failRemove) throw new Error("Object remove failed");
    this.data.delete(key);
  }
}
