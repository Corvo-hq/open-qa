import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeClock } from "@corvo/qa-engine/testing";
import { runEventSchema } from "@corvo/qa-engine/protocol";
import { EventLog } from "./event-log";

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "qa-stage-log-")), "events.ndjson");
}

describe("EventLog", () => {
  it("masks nested status and type secrets before disk, memory and subscribers", () => {
    const log = new EventLog(tempFile(), new FakeClock());
    const secret = "fake-only-nested-token";
    log.redactor.add([secret]);
    const seen: unknown[] = [];
    log.subscribe((event) => seen.push(event));
    log.append({
      kind: "action",
      by: "agent",
      tool: "view_text",
      args: {},
      data: { status: secret, dom: [{ attributes: { type: secret } }] },
      ok: true,
      ms: 0,
    });
    const stored = readFileSync(log.file, "utf8");
    expect(stored).not.toContain(secret);
    expect(JSON.parse(stored)).toMatchObject({
      kind: "action",
      by: "agent",
      data: { status: "***", dom: [{ attributes: { type: "***" } }] },
    });
    expect(log.after(0)).toEqual(seen);
    expect(seen).toEqual([runEventSchema.parse(JSON.parse(stored))]);
  });
  it("keeps protocol words and keys valid when explicit secrets collide with them", () => {
    const log = new EventLog(tempFile(), new FakeClock());
    log.redactor.add(["text", "agent", "pass", "page", "log"]);
    log.append({ kind: "agent_text", by: "agent", text: "text agent" });
    log.append({
      kind: "view_opened",
      by: "system",
      actor: "alice",
      view: "web",
      type: "page",
      url: "https://example.test",
    });
    log.append({ kind: "run_finished", by: "conductor", verdict: "passed" });
    log.append({ kind: "console", by: "system", view: "web", level: "log", text: "text" });
    const lines = readFileSync(log.file, "utf8").trim().split("\n");
    expect(lines.map((line) => runEventSchema.parse(JSON.parse(line)))).toEqual(log.after(0));
    expect(log.after(0)[0]).toMatchObject({ kind: "agent_text", by: "agent", text: "*** ***" });
  });
  it("masks direct driver events before disk, memory and subscribers, including encoded values", () => {
    const log = new EventLog(tempFile(), new FakeClock());
    const secret = "fake-stage/private-token";
    log.redactor.add([secret]);
    const seen: unknown[] = [];
    log.subscribe((event) => seen.push(event));
    for (const text of [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")])
      log.append({ kind: "console", by: "system", view: "alice.web", level: "log", text });
    expect(readFileSync(log.file, "utf8")).not.toContain(secret);
    expect(log.after(0)).toEqual(seen);
    expect(seen).toHaveLength(3);
    expect(seen.every((event) => (event as { text: string }).text === "***")).toBe(true);
  });
  it("numbers events from 1, stamps stage time and writes one NDJSON line each", () => {
    const clock = new FakeClock();
    const log = new EventLog(tempFile(), clock);
    const first = log.append({ kind: "agent_text", by: "agent", actor: "alice", text: "嗨" });
    clock.advance(250);
    const second = log.append({ kind: "view_closed", by: "conductor", view: "alice.web" });

    expect(first).toMatchObject({ seq: 1, t: 0 });
    expect(second).toMatchObject({ seq: 2, t: 250 });
    const lines = readFileSync(log.file, "utf8").trimEnd().split("\n");
    expect(lines.map((line) => runEventSchema.parse(JSON.parse(line)))).toEqual([first, second]);
    expect(log.seq).toBe(2);
  });

  it("returns only events strictly after a seq", () => {
    const log = new EventLog(tempFile(), new FakeClock());
    for (const text of ["a", "b", "c"]) log.append({ kind: "agent_text", by: "agent", text });

    expect(log.after(0).map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(log.after(2).map((event) => event.seq)).toEqual([3]);
    expect(log.after(3)).toEqual([]);
    expect(log.after(99)).toEqual([]);
  });

  it("rejects an event the protocol does not allow and leaves the log unchanged", () => {
    const log = new EventLog(tempFile(), new FakeClock());
    expect(() =>
      log.append({ kind: "agent_text", by: "agent", text: "x", video: "run.mp4" } as never)
    ).toThrow();
    expect(log.seq).toBe(0);
    expect(log.after(0)).toEqual([]);
  });

  it("notifies subscribers until they unsubscribe", () => {
    const log = new EventLog(tempFile(), new FakeClock());
    const seen: number[] = [];
    const unsubscribe = log.subscribe((event) => seen.push(event.seq));
    log.append({ kind: "agent_text", by: "agent", text: "a" });
    unsubscribe();
    log.append({ kind: "agent_text", by: "agent", text: "b" });
    expect(seen).toEqual([1]);
  });

  it("refuses to continue a log that already has events", () => {
    const file = tempFile();
    writeFileSync(file, "{}\n");
    expect(() => new EventLog(file, new FakeClock())).toThrow(/already has events/);
  });
});
