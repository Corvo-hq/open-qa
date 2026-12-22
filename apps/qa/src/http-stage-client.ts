import { setTimeout as delay } from "node:timers/promises";
import type { StageClient, StageHandle } from "@corvo/qa-engine";
import { controlSchemas, parseRunEvent, type RunEvent } from "@corvo/qa-engine/protocol";

interface Schema<T> {
  parse(value: unknown): T;
}
export interface HttpStageClientOptions {
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  eventIdleTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export class HttpStageClient implements StageClient {
  addRedactions = this.post("/redactions", controlSchemas.addRedactions);
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly eventIdleTimeoutMs: number;
  private readonly requestTimeoutMs: number;

  constructor(
    handle: Pick<StageHandle, "endpoint" | "conductorToken">,
    options: HttpStageClientOptions = {}
  ) {
    const endpoint = new URL(handle.endpoint);
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    ) {
      throw new Error("Stage endpoint must be an HTTP URL without credentials, query or fragment");
    }
    this.endpoint = endpoint.href.replace(/\/$/, "");
    this.headers = { authorization: `Bearer ${handle.conductorToken}` };
    this.reconnectDelayMs = options.reconnectDelayMs ?? 250;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 5_000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 8;
    this.eventIdleTimeoutMs = options.eventIdleTimeoutMs ?? 45_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  captureEvidence = this.post("/evidence", controlSchemas.captureEvidence);
  replay = this.post("/replay", controlSchemas.replay);
  executeTools = this.post("/tools/execute", controlSchemas.executeTools);
  fire = this.post("/fire", controlSchemas.fire);
  setStep = this.post("/actor/step", controlSchemas.setStep);
  openView = this.post("/views", controlSchemas.openView);
  renderView = this.post("/views/render", controlSchemas.renderView);
  closeView = this.post("/views/close", controlSchemas.closeView);
  expect = this.post("/expect", controlSchemas.expect);
  recordStart = this.post("/record/start", controlSchemas.recordStart);
  recordStop = this.post("/record/stop", controlSchemas.recordStop);
  flushArtifacts = this.post("/artifacts/flush", controlSchemas.flushArtifacts);

  health(signal?: AbortSignal) {
    return this.request("GET", "/health", controlSchemas.health.response, undefined, signal);
  }

  private post<Request, Response>(
    path: string,
    schemas: { request: Schema<Request>; response: Schema<Response> }
  ) {
    return (request: Request, signal?: AbortSignal): Promise<Response> => {
      let body: string;
      try {
        body = JSON.stringify(schemas.request.parse(request));
      } catch {
        return Promise.reject(new Error(`Invalid stage request for POST ${path}`));
      }
      // Fire completes only after all actions do; its caller supplies the step deadline.
      return this.request(
        "POST",
        path,
        schemas.response,
        body,
        signal,
        path === "/fire" || path === "/replay"
      );
    };
  }

  private async request<T>(
    method: string,
    path: string,
    schema: Schema<T>,
    body?: string,
    signal?: AbortSignal,
    useCallerDeadline = false
  ): Promise<T> {
    const combined =
      useCallerDeadline && signal
        ? signal
        : AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(this.requestTimeoutMs),
          ]);
    const response = await fetch(`${this.endpoint}${path}`, {
      method,
      headers: { ...this.headers, "content-type": "application/json" },
      body,
      signal: combined,
      redirect: "manual",
    });
    if (!response.ok) {
      if (method === "POST" && path === "/views" && response.status === 403) {
        const body = await response.json().catch(() => null);
        if (body?.error?.code === "url_forbidden")
          throw new Error("POST /views failed with 403: url_forbidden (QA navigation policy)");
      } else await response.body?.cancel();
      throw new Error(`${method} ${path} failed with ${response.status}`);
    }
    try {
      return schema.parse(await response.json());
    } catch {
      combined.throwIfAborted();
      throw new Error(`Invalid stage response for ${method} ${path}`);
    }
  }

  async *events(afterSeq: number, signal?: AbortSignal): AsyncIterable<RunEvent> {
    let cursor = controlSchemas.events.request.parse({ afterSeq }).afterSeq;
    let attempts = 0;
    const reconnect = () => this.reconnect(attempts++, signal);
    while (!signal?.aborted) {
      const connection = new AbortController();
      const combined = signal ? AbortSignal.any([signal, connection.signal]) : connection.signal;
      const timeout = setTimeout(() => connection.abort(), this.requestTimeoutMs);
      let response: Response;
      try {
        response = await fetch(`${this.endpoint}/events?afterSeq=${cursor}`, {
          headers: this.headers,
          signal: combined,
          redirect: "manual",
        });
      } catch {
        clearTimeout(timeout);
        if (!(await reconnect())) return;
        continue;
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status !== 408 && response.status !== 429 && response.status < 500) {
          throw new Error(`GET /events failed with ${response.status}`);
        }
      } else {
        if (
          response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
            "text/event-stream" ||
          !response.body
        ) {
          await response.body?.cancel();
          throw new Error("Invalid stage event stream");
        }
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = "";
        let data: string[] = [];
        let frameSize = 0;
        try {
          while (!signal?.aborted) {
            let chunk: Awaited<ReturnType<typeof reader.read>>;
            const idle = setTimeout(() => connection.abort(), this.eventIdleTimeoutMs);
            try {
              chunk = await reader.read();
            } catch {
              break;
            } finally {
              clearTimeout(idle);
            }
            if (chunk.done) break;
            buffer += chunk.value;
            let boundary: RegExpExecArray | null;
            while ((boundary = /\r\n|\r|\n/.exec(buffer))) {
              if (boundary[0] === "\r" && boundary.index === buffer.length - 1) break;
              const line = buffer.slice(0, boundary.index);
              buffer = buffer.slice(boundary.index + boundary[0].length);
              frameSize += line.length;
              if (frameSize > 1024 * 1024) throw new Error("Stage event exceeds the size limit");
              if (line === "") {
                frameSize = 0;
                if (!data.length) continue;
                let value: unknown;
                try {
                  value = JSON.parse(data.join("\n"));
                } catch {
                  throw new Error("Stage event: invalid JSON");
                }
                const event = parseRunEvent(value, "Stage event");
                data = [];
                if (event.seq > cursor) {
                  if (event.seq !== cursor + 1)
                    throw new Error(
                      `Stage event sequence gap: expected ${cursor + 1}, received ${event.seq}`
                    );
                  cursor = event.seq;
                  attempts = 0;
                  yield event;
                }
              } else if (line === "data" || line.startsWith("data:")) {
                data.push(line.slice(5).replace(/^ /, ""));
              }
            }
            if (buffer.length + frameSize > 1024 * 1024)
              throw new Error("Stage event exceeds the size limit");
          }
        } finally {
          connection.abort();
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      if (!(await reconnect())) return;
    }
  }

  private async reconnect(attempt: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (attempt >= this.maxReconnectAttempts)
      throw new Error("Stage event stream could not be re-established");
    const backoff = Math.min(this.maxReconnectDelayMs, this.reconnectDelayMs * 2 ** attempt);
    try {
      await delay(backoff * (0.8 + Math.random() * 0.2), undefined, { signal });
      return true;
    } catch {
      if (signal?.aborted) return false;
      throw new Error("Stage reconnect delay failed");
    }
  }
}
