import { ARTIFACT_NAMESPACES } from "@corvo/qa-engine";
import { Storage, type GetSignedUrlConfig } from "@google-cloud/storage";
import type { EventObjects } from "../../db/event-chunks";
import { sha256 } from "../../db/event-chunks";
import { publicId } from "../../public-id";

export interface GcsClient {
  write(key: string, data: Uint8Array): Promise<void>;
  read(key: string): Promise<Uint8Array>;
  remove(key: string): Promise<void>;
  sign(key: string, options: GetSignedUrlConfig): Promise<string>;
  list(prefix: string): AsyncIterable<string>;
  erase(key: string): Promise<void>;
}
export function errorCode(error: unknown): number | undefined {
  if (error && typeof error === "object" && "code" in error) return Number(error.code);
}
export function createGcsClient(bucketName: string): GcsClient {
  if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucketName))
    throw new Error("Invalid QA artifact bucket");
  const bucket = new Storage({ retryOptions: { autoRetry: false } }).bucket(bucketName);
  return {
    async write(key, data) {
      await bucket.file(key).save(Buffer.from(data), {
        resumable: false,
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: { contentType: "application/octet-stream", cacheControl: "private, no-store" },
      });
    },
    async read(key) {
      const [metadata] = await bucket.file(key).getMetadata();
      if (
        !metadata.generation ||
        !Number.isSafeInteger(Number(metadata.size)) ||
        Number(metadata.size) > 64 * 1024 * 1024
      )
        throw new Error("Artifact exceeds download limit");
      const [data] = await bucket.file(key, { generation: metadata.generation }).download();
      return data;
    },
    async remove(key) {
      await bucket.file(key).delete({ ignoreNotFound: true });
    },
    async sign(key, options) {
      const [url] = await bucket.file(key).getSignedUrl(options);
      return url;
    },
    async *list(prefix) {
      for await (const file of bucket.getFilesStream({ prefix })) yield file.name as string;
    },
    async erase(key) {
      // Keep an empty generation so outstanding create-only PUTs cannot resurrect data.
      await bucket.file(key).save(Buffer.alloc(0), {
        resumable: false,
        metadata: { contentType: "application/octet-stream", cacheControl: "private, no-store" },
      });
    },
  };
}
export function objectPath(key: string): string {
  if (
    key.length > 1024 ||
    key.split("/").some((part) => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part))
  )
    throw new Error("Invalid artifact object path");
  return key;
}

export class GcsEventObjects implements EventObjects {
  constructor(
    private readonly client: GcsClient,
    private readonly projectId: string
  ) {
    publicId.parse(projectId);
  }
  private key(key: string) {
    objectPath(key);
    if (!key.startsWith(`events/${this.projectId}/`)) throw new Error("Object scope denied");
    return `open-qa-runs/${key}`;
  }
  async putImmutable(key: string, data: Uint8Array) {
    const object = this.key(key);
    if (data.byteLength > 4 * 1024 * 1024) throw new Error("Event chunk exceeds upload limit");
    try {
      await this.client.write(object, data);
    } catch (error) {
      // eslint-disable-next-line preserve-caught-error -- SDK causes may expose signed URLs or credentials.
      if (errorCode(error) !== 412) throw new Error("GCS event upload failed");
      const previous = await this.read(key);
      // eslint-disable-next-line preserve-caught-error -- SDK causes may expose signed URLs or credentials.
      if (sha256(previous) !== sha256(data)) throw new Error("Immutable object content conflict");
    }
  }
  async read(key: string) {
    objectPath(key);
    const explicit = ARTIFACT_NAMESPACES.some((namespace) =>
      key.startsWith(`${namespace}/${this.projectId}/`)
    );
    const object = explicit ? key : this.key(key);
    try {
      return await this.client.read(object);
    } catch {
      throw new Error("GCS event object unavailable");
    }
  }
  async remove(key: string) {
    this.key(key);
    try {
      for (const namespace of ARTIFACT_NAMESPACES) {
        try {
          await this.client.remove(`${namespace}/${key}`);
        } catch (error) {
          if (errorCode(error) !== 404) throw error;
        }
      }
    } catch (error) {
      // eslint-disable-next-line preserve-caught-error -- SDK causes may expose signed URLs or credentials.
      if (errorCode(error) !== 404) throw new Error("GCS event removal failed");
    }
  }
}
