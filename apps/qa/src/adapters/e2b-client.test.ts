import { afterEach, expect, it, vi } from "vitest";
import { AuthenticationError, RateLimitError, Sandbox, ServiceBusyError, TimeoutError } from "e2b";
import { createQaE2bClient, e2bConfig } from "./e2b-client";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
it("requires explicit QA credentials and immutable image tags without product fallback", () => {
  vi.stubEnv("E2B_API_KEY", "product-secret");
  expect(() =>
    e2bConfig({ E2B_API_KEY: "product-secret", QA_STAGE_IMAGE_TAG: "a".repeat(20) })
  ).toThrow("QA_E2B_CONFIG");
  expect(() => createQaE2bClient("")).toThrow("QA_E2B_CONFIG");
  expect(() => e2bConfig({ QA_E2B_API_KEY: "qa-secret", QA_STAGE_IMAGE_TAG: "latest" })).toThrow(
    "QA_E2B_CONFIG"
  );
  expect(
    e2bConfig({ QA_E2B_API_KEY: "qa-secret", QA_STAGE_IMAGE_TAG: "a".repeat(20) }).apiKey
  ).toBe("qa-secret");
});
it("launches a stage with explicit config and waits for Xvfb before starting the desktop", async () => {
  const run = vi.fn(async () => ({}));
  const read = vi.fn(async () => new ReadableStream());
  const kill = vi.fn(async () => true);
  const setTimeout = vi.fn(async () => {});
  const create = vi.spyOn(Sandbox, "create").mockResolvedValue({
    sandboxId: "sandbox",
    getHost: () => "4101-sandbox.e2b.app",
    commands: { run },
    files: { read },
    setTimeout,
    kill,
  } as unknown as Sandbox);
  const client = createQaE2bClient("qa-secret");
  const sandbox = await client.create("open-qa-stage-s:tag", {
    metadata: { owner: "open-qa" },
    timeoutMs: 180000,
  });
  expect(create).toHaveBeenCalledWith(
    "open-qa-stage-s:tag",
    expect.objectContaining({
      apiKey: "qa-secret",
      domain: "e2b.app",
      apiUrl: "https://api.e2b.app",
      debug: false,
      retries: 0,
      lifecycle: { onTimeout: "kill" },
    })
  );
  const signal = new AbortController().signal;
  await sandbox.start({ conductorToken: "run-token" }, true, signal);
  expect(run.mock.calls.map((call) => (call as unknown as string[])[0])).toEqual([
    expect.stringContaining("Xvfb"),
    expect.stringContaining("xdpyinfo"),
    expect.stringContaining("startxfce4"),
    "node /opt/open-qa-stage/stage.mjs",
  ]);
  expect(JSON.stringify(run.mock.calls)).not.toContain("qa-secret");
  expect(JSON.stringify(run.mock.calls)).not.toContain("product-secret");
  await sandbox.read("/export/events.ndjson", signal);
  expect(read).toHaveBeenCalledWith("/export/events.ndjson", {
    format: "stream",
    signal,
    requestTimeoutMs: 30000,
  });
  await sandbox.setTimeout(120_000);
  expect(setTimeout).toHaveBeenCalledExactlyOnceWith(120_000, { requestTimeoutMs: 10_000 });
  await sandbox.kill();
  expect(kill).toHaveBeenCalledOnce();
});
it.each([
  [new AuthenticationError("secret-auth"), "QA_E2B_AUTH_FAILED"],
  [new RateLimitError("secret-rate"), "QA_E2B_RATE_LIMITED"],
  [new ServiceBusyError("secret-busy"), "QA_E2B_UNAVAILABLE"],
  [Object.assign(new Error("secret-response"), { statusCode: 403 }), "QA_E2B_AUTH_FAILED"],
  [Object.assign(new Error("secret-response"), { statusCode: 429 }), "QA_E2B_RATE_LIMITED"],
  [Object.assign(new Error("secret-response"), { statusCode: 503 }), "QA_E2B_UNAVAILABLE"],
  [new TimeoutError("secret-timeout"), "QA_E2B_TIMEOUT"],
  [new Error("secret-response"), "QA_E2B_CREATE_FAILED"],
])("sanitizes provider failures", async (error, code) => {
  vi.spyOn(Sandbox, "create").mockRejectedValue(error);
  await expect(
    createQaE2bClient("qa-secret").create("template", { metadata: {}, timeoutMs: 1000 })
  ).rejects.toThrow(code as string);
});
it("walks every page with server-side QA ownership filters", async () => {
  const list = vi.spyOn(Sandbox, "list").mockImplementation((options) => {
    const owner = options?.query?.metadata?.owner;
    const pages = { hasNext: true, nextItems: vi.fn() };
    pages.nextItems
      .mockResolvedValueOnce([{ sandboxId: `${owner}-first`, metadata: { owner } }])
      .mockImplementationOnce(async () => {
        pages.hasNext = false;
        return [{ sandboxId: `${owner}-second`, metadata: { owner } }];
      });
    return pages as unknown as ReturnType<typeof Sandbox.list>;
  });
  const entries = [];
  for await (const item of createQaE2bClient("qa-secret").list("project")) entries.push(item.id);
  expect(entries).toEqual(["open-qa-first", "open-qa-second"]);
  expect(list).toHaveBeenCalledTimes(1);
  for (const owner of ["open-qa"])
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "qa-secret",
        query: {
          metadata: { owner, projectId: "project" },
          state: ["running", "paused"],
        },
      })
    );
});
it("treats already-removed sandboxes as successfully cleaned", async () => {
  const kill = vi.spyOn(Sandbox, "kill").mockResolvedValue(false);
  await createQaE2bClient("qa-secret").kill("gone");
  expect(kill).toHaveBeenCalledWith("gone", expect.objectContaining({ apiKey: "qa-secret" }));
});
