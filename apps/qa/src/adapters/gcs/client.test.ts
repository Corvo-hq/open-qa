import { beforeEach, expect, it, vi } from "vitest";
const sdk = vi.hoisted(() => ({
  options: vi.fn(),
  file: vi.fn(),
  save: vi.fn(),
  getMetadata: vi.fn(),
  download: vi.fn(),
  delete: vi.fn(),
  getSignedUrl: vi.fn(),
  getFilesStream: vi.fn(),
}));
vi.mock("@google-cloud/storage", () => ({
  Storage: class {
    constructor(options: unknown) {
      sdk.options(options);
    }
    bucket() {
      return { file: sdk.file, getFilesStream: sdk.getFilesStream };
    }
  },
}));
import { createGcsClient } from "./client";
beforeEach(() => {
  vi.resetAllMocks();
  sdk.file.mockReturnValue({
    save: sdk.save,
    getMetadata: sdk.getMetadata,
    download: sdk.download,
    delete: sdk.delete,
    getSignedUrl: sdk.getSignedUrl,
  });
  sdk.getMetadata.mockResolvedValue([{ generation: "42", size: "3" }]);
  sdk.download.mockResolvedValue([Buffer.from("abc")]);
  sdk.getSignedUrl.mockResolvedValue(["fake-url"]);
});
it("configures immutable/no-store uploads and generation-pinned bounded reads without credentials", async () => {
  const client = createGcsClient("fake-bucket");
  expect(sdk.options).toHaveBeenCalledWith({ retryOptions: { autoRetry: false } });
  await client.write("key", Buffer.from("abc"));
  expect(sdk.save).toHaveBeenCalledWith(
    Buffer.from("abc"),
    expect.objectContaining({
      resumable: false,
      preconditionOpts: { ifGenerationMatch: 0 },
      metadata: { contentType: "application/octet-stream", cacheControl: "private, no-store" },
    })
  );
  expect(await client.read("key")).toEqual(Buffer.from("abc"));
  expect(sdk.file).toHaveBeenCalledWith("key", { generation: "42" });
  await client.erase("key");
  expect(sdk.save).toHaveBeenLastCalledWith(
    Buffer.alloc(0),
    expect.objectContaining({
      metadata: { contentType: "application/octet-stream", cacheControl: "private, no-store" },
    })
  );
  await client.remove("key");
  expect(sdk.delete).toHaveBeenCalledWith({ ignoreNotFound: true });
  expect(await client.sign("key", { action: "read", expires: 1000 })).toBe("fake-url");
});
it.each([
  { generation: "42", size: "invalid" },
  { generation: "42", size: String(64 * 1024 * 1024 + 1) },
  { size: "3" },
])("refuses invalid/oversized metadata before download", async (metadata) => {
  sdk.getMetadata.mockResolvedValue([metadata]);
  await expect(createGcsClient("fake-bucket").read("key")).rejects.toThrow("limit");
  expect(sdk.download).not.toHaveBeenCalled();
});
it("streams cleanup listings instead of truncating long periodic runs", async () => {
  sdk.getFilesStream.mockImplementation(async function* () {
    for (let i = 0; i < 10002; i++) yield { name: `prefix/${i}` };
  });
  let count = 0;
  for await (const key of createGcsClient("fake-bucket").list("prefix/")) {
    expect(key.startsWith("prefix/")).toBe(true);
    count++;
  }
  expect(count).toBe(10002);
});
