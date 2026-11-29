import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { z } from "zod";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import type { controlSchemas } from "@corvo/qa-engine/protocol";
import type { EventInput } from "./event-log";

export interface DriverContext {
  emit(event: EventInput): RunEvent;
  // Aborts when the conductor drops the request.
  signal: AbortSignal;
  // Bounds expectation reads without canceling browser rendering or the caller.
  expectDeadline?: AbortSignal;
}

type Schemas = typeof controlSchemas;
export type DriverMethod = Exclude<
  keyof Schemas,
  "captureEvidence" | "replay" | "health" | "events" | "executeTools" | "fire" | "addRedactions"
>;

// What the control API runs. Views (#1003), expect (#1005), recording and
// artifact flushing (#1006) plug in here; a missing driver answers 501.
// setStep is an optional boundary hook: the server always owns its gateway update.
export type StageDrivers = {
  [M in DriverMethod]: (
    request: z.infer<Schemas[M]["request"]>,
    context: DriverContext
  ) => Promise<z.infer<Schemas[M]["response"]>>;
};

// Thrown by a driver to answer the conductor with a specific status.
export class StageError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}
