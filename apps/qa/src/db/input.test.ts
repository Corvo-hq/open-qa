import { describe, expect, it } from "vitest";
import { encodeEvents, readChunk, sha256 } from "./event-chunks";
import { parseResourceManifest } from "./resources";
import { QaDatabase } from "./database";
import type { RunEvent } from "@corvo/qa-engine/protocol";

describe("QA PostgreSQL input boundaries without Docker", () => {
  it("rejects credentials, malformed refs and duplicate resource IDs without echoing values", () => {
    const reference = {
      id: "qa-1",
      kind: "app-user",
      canonicalId: "qa-1",
      secretRef: "projects/qa/secrets/qa-1/versions/latest",
    };
    expect(parseResourceManifest([reference])).toEqual([{ ...reference, kind: "app-user" }]);
    for (const value of [
      [{ ...reference, token: "secret-sentinel" }],
      [{ ...reference, secretRef: "secret-sentinel" }],
      [reference, reference],
    ]) {
      expect(() => parseResourceManifest(value)).toThrow("Invalid resource manifest");
      try {
        parseResourceManifest(value);
      } catch (error) {
        expect(String(error)).not.toContain("secret-sentinel");
      }
    }
  });
  it("canonicalizes content for retries and rejects unsafe sequence/time/size boundaries", () => {
    const event: RunEvent = { seq: 1, t: 0, kind: "run_phase", phase: "queued", by: "system" };
    expect(encodeEvents([event]).hash).toBe(
      encodeEvents([{ by: "system", phase: "queued", kind: "run_phase", t: 0, seq: 1 }]).hash
    );
    expect(() => encodeEvents([event, { ...event, seq: 1 }])).toThrow("sequence");
    expect(() => encodeEvents([{ ...event, seq: Number.MAX_SAFE_INTEGER + 1 }])).toThrow();
    expect(() =>
      encodeEvents([
        { ...event, t: 1 },
        { ...event, seq: 2, t: 0 },
      ])
    ).toThrow("time");
    expect(() =>
      encodeEvents([
        { seq: 1, t: 0, kind: "agent_text", by: "agent", text: "x".repeat(4 * 1024 * 1024) },
      ])
    ).toThrow("limit");
  });
  it("requires verified TLS by default for remote hosts and permits explicit opt-out", async () => {
    for (const host of ["db.example.test", "172.17.0.2"]) {
      const remote = new QaDatabase(`postgresql://u:p@${host}/qa`);
      expect(remote.pool.options.ssl).toEqual({ rejectUnauthorized: true });
      await remote.close();
    }
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      const local = new QaDatabase(`postgresql://u:p@${host}/qa`);
      expect(local.pool.options.ssl).toBe(false);
      await local.close();
    }
    for (const options of [{ ssl: false }, { ssl: { ca: "fake-ca", rejectUnauthorized: true } }]) {
      const remote = new QaDatabase("postgresql://u:p@db.example.test/qa", options);
      expect(remote.pool.options.ssl).toEqual(options.ssl);
      await remote.close();
    }
    const disabled = new QaDatabase("postgresql://u:p@db.example.test/qa?sslmode=disable");
    expect(disabled.pool.options.ssl).toBe(false);
    await disabled.close();
    for (const query of [
      "sslmode=",
      "sslmode=verify-full&sslmode=no-verify",
      "sslmode=prefer",
      "sslmode=allow",
      "sslmode=no-verify",
      "ssl=false",
      "uselibpqcompat=true",
    ])
      expect(() => new QaDatabase(`postgresql://u:p@db.example.test/qa?${query}`)).toThrow("TLS");
    expect(
      () => new QaDatabase("postgresql://u:p@db.example.test/qa?sslmode=require", { ssl: false })
    ).toThrow("TLS");
  });
  it("rejects NUL in event values and JSON keys before creating upload bytes", () => {
    for (const event of [
      { seq: 1, t: 0, kind: "step_started", by: "system", actor: "a\0", step: "login" },
      { seq: 1, t: 0, kind: "agent_text", by: "agent", text: "bad\0text" },
    ])
      expect(() => encodeEvents([event as RunEvent])).toThrow("NUL");
  });
  it("validates original chunk bytes without re-encoding parsed events", async () => {
    const event = { seq: 1, t: 0, kind: "run_phase", phase: "queued", by: "system" };
    const data = Buffer.from(JSON.stringify(event) + "\n");
    const chunk = {
      id: "batch",
      run_id: "r1",
      object_key: "key",
      sha256: sha256(data),
      count: 1,
      bytes: data.length,
      first_seq: "1",
      last_seq: "1",
      first_t: 0,
      last_t: 0,
      state: "committed",
    };
    const objects = {
      read: async () => data,
      putImmutable: async () => {},
      remove: async () => {},
    };
    expect(await readChunk(objects, chunk)).toEqual([event]);
  });
  it("rejects non-PostgreSQL URLs before opening a pool", () => {
    for (const url of ["", "libsql://localhost", "https://localhost", "not-a-url"])
      expect(() => new QaDatabase(url)).toThrow("PostgreSQL");
  });
});
