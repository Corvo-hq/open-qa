import { expect, it } from "vitest";
import { runEventSchema } from "./protocol";
import { SecretRedactor } from "./secret-redactor";
import { RunLog } from "./run-log";
import { FakeClock, MemoryRunStore } from "./testing";

it("writes valid conductor events despite explicit secrets matching protocol words", async () => {
  const store = new MemoryRunStore();
  await store.createRun({ id: "run", flow: "fake", startedAt: 0 });
  const redactor = new SecretRedactor();
  redactor.add(["text", "agent", "pass"]);
  const log = new RunLog(store, "run", new FakeClock(), 0, redactor);
  log.conductor({ kind: "agent_text", by: "agent", text: "text agent" });
  log.conductor({ kind: "run_finished", by: "conductor", verdict: "passed" });
  await log.flush();
  expect(store.getRun("run")?.events).toMatchObject([
    { kind: "agent_text", by: "agent", text: "[redacted] [redacted]" },
    { kind: "run_finished", verdict: "passed" },
  ]);
});

it.each([
  ["https://private.test", "https://private.test/path", "https://redacted.invalid/"],
  ["private.test", "https://private.test/path", "https://redacted.invalid/"],
  ["secret-scheme", "secret-scheme://public.test/path", "https://redacted.invalid/"],
  [
    "private-token",
    "https://public.test/?token=private-token",
    "https://public.test/?token=[redacted]",
  ],
  ["private-token", "https://public.test/#private-token", "https://public.test/#[redacted]"],
  ["private-token", "about:blank", "about:blank"],
  ["private-token", "data:text/plain,hello", "data:text/plain,hello"],
])("keeps URL fields valid when masking %s", (secret, url, expected) => {
  const redactor = new SecretRedactor();
  redactor.add([secret]);
  const masked = redactor.json({
    seq: 1,
    t: 0,
    kind: "network",
    by: "system",
    view: "web",
    url,
    method: "GET",
    ms: 0,
  });
  expect(masked.url).toBe(expected);
  expect(masked.url).not.toContain(secret);
  expect(runEventSchema.safeParse(masked).success).toBe(true);
});

it("does not turn malformed URLs or plain text into valid URLs", () => {
  const redactor = new SecretRedactor();
  redactor.add(["private-token"]);
  expect(redactor.json({ url: "private-token/path", text: "Failed: private-token" })).toEqual({
    url: "[redacted]/path",
    text: "Failed: [redacted]",
  });
});
