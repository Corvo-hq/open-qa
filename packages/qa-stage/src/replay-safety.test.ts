import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Response } from "playwright";
import { expect, it, vi } from "vitest";
import { rrwebEventSchema } from "@corvo/qa-engine/protocol";
import { ReplayPrivacy } from "./replay-privacy";
import { ReplayBudget, REPLAY_LIMITS } from "./replay-budget";
import { ReplayWarnings } from "./replay-warnings";
import { ReplayAssetCache } from "./replay-assets";

it("redacts content without changing keys, discriminants, tag names or URL structure", () => {
  const privacy = new ReplayPrivacy(["div", "network", "http", "e", "0", "true", "known-secret"]);
  privacy.add(["en", "true", "private-storage"], 8);
  const event = rrwebEventSchema.parse({
    type: 2,
    timestamp: 1,
    data: {
      node: {
        tagName: "div",
        textContent: "known-secret private-storage",
        attributes: { title: "known-secret" },
      },
    },
  });
  expect(privacy.event(event)).toEqual({
    type: 2,
    timestamp: 1,
    data: {
      node: { tagName: "div", textContent: "*** ***", attributes: { title: "***" } },
    },
  });
  expect(rrwebEventSchema.safeParse(privacy.event(event)).success).toBe(true);
  expect(
    privacy.value({ kind: "network", url: "http://localhost:3000/", error: "known-secret" })
  ).toEqual({ kind: "network", url: "http://localhost:3000/", error: "***" });
  expect(privacy.url("http://localhost:3000/known-secret?token=private#private")).toBe(
    "http://localhost:3000/***"
  );
});
it("bounds per-view bytes, events, document count and message rates independently", () => {
  const bytes = new ReplayBudget();
  bytes.bytes = REPLAY_LIMITS.viewBytes - 511;
  expect(bytes.event(0)).toBe(false);
  const events = new ReplayBudget();
  events.events = REPLAY_LIMITS.events;
  expect(events.event(1)).toBe(false);
  const documents = new ReplayBudget();
  for (let i = 0; i < REPLAY_LIMITS.segments; i++)
    expect(documents.admit(1, true, i * 1000)).toBe("accept");
  expect(documents.admit(1, true, REPLAY_LIMITS.segments * 1000)).toBe("stop");
  const messages = new ReplayBudget();
  for (let i = 0; i < REPLAY_LIMITS.messagesPerSecond; i++)
    expect(messages.admit(1, false, 0)).toBe("accept");
  expect(messages.admit(1, false, 0)).toBe("drop");
  expect(messages.admit(1, false, 1000)).toBe("accept");
});
it.each([false, true])(
  "drops transient rate excess but stops a sustained flood (begin=%s)",
  (begin) => {
    const budget = new ReplayBudget();
    const allowance = begin ? REPLAY_LIMITS.beginsPerSecond : REPLAY_LIMITS.messagesPerSecond;
    const fill = (now: number) => {
      for (let i = 0; i < allowance; i++) expect(budget.admit(1, begin, now)).toBe("accept");
    };
    fill(0);
    for (let i = 0; i < 9; i++) expect(budget.admit(1, begin, 0)).toBe("drop");
    // A successfully accepted message resets the streak, including across windows.
    fill(1000);
    for (let i = 0; i < 9; i++) expect(budget.admit(1, begin, 1000)).toBe("drop");
    expect(budget.admit(1, begin, 1000)).toBe("stop");
    if (begin) expect(budget.segments).toBe(2 * allowance);
  }
);
it("drops an oversized message without spending the document budget or poisoning later messages", () => {
  const budget = new ReplayBudget();
  expect(budget.admit(REPLAY_LIMITS.messageBytes + 1, true, 0)).toBe("drop");
  expect(budget.segments).toBe(0);
  expect(budget.admit(1, true, 0)).toBe("accept");
  expect(budget.segments).toBe(1);
});
it("still accepts ordinary events after a transient document-start burst", () => {
  const budget = new ReplayBudget();
  for (let i = 0; i < REPLAY_LIMITS.beginsPerSecond; i++)
    expect(budget.admit(1, true, 0)).toBe("accept");
  expect(budget.admit(1, true, 0)).toBe("drop");
  expect(budget.admit(1, false, 0)).toBe("accept");
});
it("bounds warnings from arbitrarily many distinct resource failures", () => {
  const warnings = new ReplayWarnings();
  for (let i = 0; i < 10000; i++) warnings.add(`${i}: ${"X".repeat(2000)}`);
  expect(warnings.values()).toHaveLength(101);
  expect(warnings.values().at(-1)).toBe("9900 more warnings omitted");
  expect(warnings.values().every((warning) => warning.length <= 1000)).toBe(true);
});
it("limits resource concurrency and skips malformed index entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "replay-resources-"));
  const cache = new ReplayAssetCache(dir, new ReplayPrivacy([]));
  let active = 0,
    maximum = 0;
  const bodies: Array<() => void> = [];
  const response = (i: number) =>
    ({
      request: () => ({ resourceType: () => "stylesheet" }),
      ok: () => true,
      url: () => `http://localhost/${i}.css`,
      headerValue: async (name: string) => (name === "content-type" ? "not a MIME" : null),
      body: async () => {
        active++;
        maximum = Math.max(active, maximum);
        await new Promise<void>((resolve) => bodies.push(resolve));
        active--;
        return Buffer.from("body {}");
      },
    }) as unknown as Response;
  try {
    for (let i = 0; i < 20; i++) cache.capture(response(i));
    await vi.waitFor(() => expect(bodies.length).toBe(4));
    for (let batch = 0; batch < 5; batch++) {
      bodies.splice(0).forEach((resolve) => resolve());
      if (batch < 4) await vi.waitFor(() => expect(bodies.length).toBe(4));
    }
    cache.assets.bad = { hash: "invalid", mime: "", bytes: 0 };
    await cache.flush();
    expect(maximum).toBe(4);
    const index = JSON.parse(await readFile(join(dir, "assets/index.json"), "utf8"));
    expect(Object.keys(index)).toHaveLength(20);
    expect(index["http://localhost/0.css"].mime).toBe("application/octet-stream");
    expect(cache.warnings.values()).toContain("Invalid resource omitted");
  } finally {
    bodies.splice(0).forEach((resolve) => resolve());
    await rm(dir, { recursive: true, force: true });
  }
});

it("sanitizes rrweb navigation metadata without corrupting the URL origin or port", () => {
  const privacy = new ReplayPrivacy(["abcdefghijklmnop"]);
  const event = rrwebEventSchema.parse({
    type: 4,
    timestamp: 1,
    data: {
      href: "http://user:pass@localhost:3000/invite/abcdefghijklmnop?token=private&lang=en#private",
      width: 1568,
      height: 980,
    },
  });
  expect(privacy.event(event)).toEqual({
    type: 4,
    timestamp: 1,
    data: {
      href: "http://localhost:3000/invite/***",
      width: 1568,
      height: 980,
    },
  });
});
