import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import type { StageClient } from "@corvo/qa-engine";
import { controlSchemas, runEventSchema, type RunEvent } from "@corvo/qa-engine/protocol";
import { startStageServer, type RunningStage, type StageExtensions } from "./server";

// Test-only StageClient over HTTP. The conductor's real adapter lives in
// apps/qa, which may not import this package.
export class TestStageClient implements StageClient {
  constructor(
    private readonly url: string,
    private readonly token: string
  ) {}

  fire = this.post("/fire", controlSchemas.fire.response);
  setStep = this.post("/actor/step", controlSchemas.setStep.response);
  openView = this.post("/views", controlSchemas.openView.response);
  renderView = this.post("/views/render", controlSchemas.renderView.response);
  closeView = this.post("/views/close", controlSchemas.closeView.response);
  expect = this.post("/expect", controlSchemas.expect.response);
  recordStart = this.post("/record/start", controlSchemas.recordStart.response);
  recordStop = this.post("/record/stop", controlSchemas.recordStop.response);
  flushArtifacts = this.post("/artifacts/flush", controlSchemas.flushArtifacts.response);

  async health(signal?: AbortSignal) {
    const res = await fetch(`${this.url}/health`, { signal });
    return controlSchemas.health.response.parse(await res.json());
  }

  async *events(afterSeq: number, signal?: AbortSignal): AsyncIterable<RunEvent> {
    const res = await fetch(`${this.url}/events?afterSeq=${afterSeq}`, {
      headers: { authorization: `Bearer ${this.token}` },
      signal,
    });
    if (!res.ok || !res.body) throw new Error(`GET /events failed with ${res.status}`);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const data = buffer
            .slice(0, end)
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6))
            .join("\n");
          buffer = buffer.slice(end + 2);
          if (data) yield runEventSchema.parse(JSON.parse(data));
        }
      }
    } catch (err) {
      if (signal?.aborted) return;
      throw err;
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  private post<Response>(path: string, schema: z.ZodType<Response>) {
    return async (request: unknown, signal?: AbortSignal): Promise<Response> => {
      const res = await fetch(`${this.url}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify(request),
        signal,
      });
      if (!res.ok) throw new Error(`POST ${path} failed with ${res.status}: ${await res.text()}`);
      return schema.parse(await res.json());
    };
  }
}

export const TEST_TOKENS = {
  conductorToken: "conductor-".padEnd(40, "c"),
  actorTokens: { alice: "alice-".padEnd(40, "a"), bob: "bob-".padEnd(40, "b") },
};

export async function startTestStage(extensions: StageExtensions = {}): Promise<RunningStage> {
  const dir = await mkdtemp(join(tmpdir(), "qa-stage-"));
  return startStageServer({ host: "127.0.0.1", port: 0, dir, ...TEST_TOKENS }, extensions);
}
