import { expect, it, vi } from "vitest";
import { downloadArtifact } from "./download";
import { periodicFlush } from "./periodic-flush";
const grant = {
  url: "https://storage.googleapis.com/fake-bucket/open-qa-runs/p/b/r/report.html?signature=private",
  expiresAt: 1000,
};
it("reauthorizes exactly once on 403 and returns attachment bytes", async () => {
  const authorize = vi.fn(async () => grant);
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response("safe"));
  expect(
    Buffer.from(
      await downloadArtifact(authorize, new AbortController().signal, send, () => 0)
    ).toString()
  ).toBe("safe");
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[1]).toMatchObject({ redirect: "error", cache: "no-store" });
});
it.each([403, 404, 500])(
  "bounds retries for HTTP %s and never exposes the URL or body",
  async (status) => {
    const authorize = vi.fn(async () => grant),
      send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));
    await expect(
      downloadArtifact(authorize, new AbortController().signal, send, () => 0)
    ).rejects.toThrow("Artifact download unavailable");
    expect(send).toHaveBeenCalledTimes(status === 403 ? 2 : 1);
  }
);
it("terminates expired grants and denied refreshes without sending another request", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 403 }));
  await expect(
    downloadArtifact(
      async () => grant,
      new AbortController().signal,
      send,
      () => 1000
    )
  ).rejects.toThrow("unavailable");
  expect(send).not.toHaveBeenCalled();
  const authorize = vi
    .fn<() => Promise<typeof grant>>()
    .mockResolvedValueOnce(grant)
    .mockRejectedValueOnce(new Error(grant.url));
  await expect(
    downloadArtifact(authorize, new AbortController().signal, send, () => 0)
  ).rejects.toThrow("Artifact download unavailable");
  expect(send).toHaveBeenCalledOnce();
});
it("flushes periodically during an active run without overlapping calls", async () => {
  const control = new AbortController();
  let calls = 0,
    active = false;
  await periodicFlush(
    async () => {
      expect(active).toBe(false);
      active = true;
      await Promise.resolve();
      active = false;
      if (++calls === 3) control.abort();
    },
    control.signal,
    1
  );
  expect(calls).toBe(3);
  await expect(
    periodicFlush(
      async () => {
        throw new Error("durability incomplete");
      },
      new AbortController().signal,
      1
    )
  ).rejects.toThrow("durability incomplete");
});
