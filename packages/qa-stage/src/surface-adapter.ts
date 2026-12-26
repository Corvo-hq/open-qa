import type {
  ReplayRequest,
  ActionTarget,
  JsonObject,
  OpenViewResponse,
  SetStepRequest,
  ToolResult,
} from "@corvo/qa-engine/protocol";
import type { z } from "zod";
import type { PixelCoordinates } from "./page-pixels";
import type { StageDrivers } from "./drivers";
import type { ActorSession } from "./mcp";

export interface ToolImage {
  data: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
}
export interface ViewObservation {
  pagePathHash?: string;
  /** Called only when returning an observation to an actor. */
  takeNavigationNotice?(): string | undefined;
  shot: string;
  shotMasked?: boolean;
  // The exact raster saved at shot, for conductor-only model evidence.
  pixels?: Uint8Array;
  // Fixed-size grayscale samples, not compressed image bytes.
  thumbnail: Uint8Array;
  fingerprint: string;
}
export interface ToolContext {
  readonly recordPlaywright?: boolean;
  readonly replay?: ReplayRequest["commands"][number];
  readonly actor: string;
  readonly view?: string;
  readonly step?: string;
  readonly level?: SetStepRequest["level"];
  readonly signal?: AbortSignal;
  readonly emit?: ActorSession["emit"];
}
export interface ToolOutput {
  data: JsonObject;
  evidence?: JsonObject;
  image?: ToolImage;
  target?: ActionTarget;
  error?: { code: string; message: string };
}
export type GatewayResult = ToolResult & { image?: ToolImage };
export interface ToolCommand<Input extends JsonObject = JsonObject> {
  name: string;
  description: string;
  scope: "view" | "actor";
  allowRendered?: boolean;
  /** Additional view-ID arguments that share ownership checks and serialization. */
  viewArgs?: readonly string[];
  inputSchema: z.ZodType<Input>;
  captureTarget?(input: Input, context: ToolContext): Promise<ActionTarget | undefined>;
  execute(input: Input, context: ToolContext): Promise<ToolOutput>;
}
export interface ViewDriver {
  list(): readonly OpenViewResponse[];
  observe(view: string, context: ToolContext): Promise<ViewObservation>;
  snapshot(view: string, context: ToolContext): Promise<string>;
  screenshot(
    view: string,
    context: ToolContext
  ): Promise<ToolImage & { masked?: boolean; coordinates?: PixelCoordinates }>;
  text(view: string, context: ToolContext): Promise<string>;
}
export interface SurfaceAdapter {
  name: string;
  tools: readonly ToolCommand[];
  views?: ViewDriver;
  expectPollIntervalMs?: number;
  retryableExpectError?: (error: unknown) => boolean;
  expect?: StageDrivers["expect"];
}
