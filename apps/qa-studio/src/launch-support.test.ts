import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { checkReady, waitForExit } from "./launch-support.mjs";

const config = { protocol: 1, fingerprint: "fixture", instanceId: "instance", readyToken: "ready" };
it("retries connection failures and reports precise handshake failures immediately", async () => {
  const failed = vi.fn().mockRejectedValue(new Error("Connection refused"));
  expect(await checkReady("http://127.0.0.1:4312", config, 100, failed)).toBe(false);
  for (const field of ["protocol", "fingerprint", "instanceId"]) {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ ...config, [field]: "wrong" }));
    await expect(checkReady("http://127.0.0.1:4312", config, 100, fetcher)).rejects.toThrow(
      `${field} mismatch`
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
  await expect(
    checkReady(
      "http://127.0.0.1:4312",
      config,
      100,
      vi.fn().mockResolvedValue(new Response("not JSON"))
    )
  ).rejects.toThrow("invalid JSON");
  await expect(
    checkReady(
      "http://127.0.0.1:4312",
      config,
      100,
      vi.fn().mockResolvedValue(new Response(null, { status: 403 }))
    )
  ).rejects.toThrow("HTTP 403");
  expect(
    await checkReady(
      "http://127.0.0.1:4312",
      config,
      100,
      vi.fn().mockResolvedValue(Response.json(config))
    )
  ).toBe(true);
});
it("observes children that exit before or after the ready response", async () => {
  for (const state of [
    { exitCode: 1, signalCode: null },
    { exitCode: null, signalCode: "SIGTERM" },
  ])
    await waitForExit(Object.assign(new EventEmitter(), state));
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const waiting = waitForExit(child);
  child.emit("exit", 0);
  await waiting;
});
it("retries transient server failures and body timeouts without hiding invalid handshakes", async () => {
  for (const status of [500, 502, 503, 504])
    expect(
      await checkReady(
        "http://127.0.0.1:4312",
        config,
        100,
        vi.fn().mockResolvedValue(new Response(null, { status }))
      )
    ).toBe(false);
  for (const name of ["AbortError", "TimeoutError"])
    expect(
      await checkReady(
        "http://127.0.0.1:4312",
        config,
        100,
        vi.fn().mockResolvedValue({
          ok: true,
          json: () => Promise.reject(new DOMException("Timed out", name)),
        })
      )
    ).toBe(false);
  for (const status of [401, 403, 404])
    await expect(
      checkReady(
        "http://127.0.0.1:4312",
        config,
        100,
        vi.fn().mockResolvedValue(new Response(null, { status }))
      )
    ).rejects.toThrow(`HTTP ${status}`);
});
