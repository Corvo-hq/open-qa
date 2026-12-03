export { createAuthenticator, type Principal } from "./auth";
export {
  loadStageConfig,
  stageConfigSchema,
  type StageConfig,
  type StageConfigInput,
} from "./config";
export { StageError, type DriverContext, type DriverMethod, type StageDrivers } from "./drivers";
export { EventLog, type EventInput, type EventListener } from "./event-log";
export type { ActorEventInput, ActorSession, RegisterTools } from "./mcp";
export {
  createStageApp,
  startStageServer,
  type RunningStage,
  type StageApp,
  type StageAppOptions,
  type StageExtensions,
} from "./server";
export { createStageClock } from "./stage-clock";
export { PageViews, PAGE_VIEWPORT } from "./page-views";
export { pageConfigSchema, type PageConfig } from "./page-policy";
export type { PixelFallback } from "./web-tools";
export { ToolGateway, type ToolGatewayOptions } from "./tool-gateway";
export type {
  GatewayResult,
  SurfaceAdapter,
  ToolCommand,
  ToolContext,
  ToolImage,
  ToolOutput,
  ViewDriver,
  ViewObservation,
} from "./surface-adapter";

export {
  renderedContentSchema,
  renderViewRequestSchema,
  renderViewResponseSchema,
  type RenderedContent,
  type RenderViewRequest,
  type RenderViewResponse,
} from "@corvo/qa-engine/protocol";
export type { ProviderSurfaceAdapter, StageProvider } from "./providers";
