import type {
  CaptureEvidenceRequest,
  CaptureEvidenceResponse,
  ReplayRequest,
  ReplayResponse,
  ExecuteToolsRequest,
  ExecuteToolsResponse,
  FireRequest,
  FireResponse,
  SetStepRequest,
  SetStepResponse,
  CloseViewRequest,
  CloseViewResponse,
  ExpectRequest,
  ExpectResponse,
  FlushArtifactsRequest,
  FlushArtifactsResponse,
  HealthResponse,
  OpenViewRequest,
  OpenViewResponse,
  RenderViewRequest,
  RenderViewResponse,
  RecordStartRequest,
  RecordStartResponse,
  RecordStopRequest,
  RecordStopResponse,
  RunEvent,
} from "../protocol";

export interface StageClient {
  captureEvidence?(
    request: CaptureEvidenceRequest,
    signal?: AbortSignal
  ): Promise<CaptureEvidenceResponse>;
  replay?(request: ReplayRequest, signal?: AbortSignal): Promise<ReplayResponse>;
  addRedactions?(request: { values: string[] }, signal?: AbortSignal): Promise<{ ok: true }>;
  executeTools?(request: ExecuteToolsRequest, signal?: AbortSignal): Promise<ExecuteToolsResponse>;
  fire(request: FireRequest, signal?: AbortSignal): Promise<FireResponse>;
  setStep(request: SetStepRequest, signal?: AbortSignal): Promise<SetStepResponse>;
  openView(request: OpenViewRequest, signal?: AbortSignal): Promise<OpenViewResponse>;
  renderView(request: RenderViewRequest, signal?: AbortSignal): Promise<RenderViewResponse>;
  closeView(request: CloseViewRequest, signal?: AbortSignal): Promise<CloseViewResponse>;
  expect(request: ExpectRequest, signal?: AbortSignal): Promise<ExpectResponse>;
  recordStart(request: RecordStartRequest, signal?: AbortSignal): Promise<RecordStartResponse>;
  recordStop(request: RecordStopRequest, signal?: AbortSignal): Promise<RecordStopResponse>;
  flushArtifacts(
    request: FlushArtifactsRequest,
    signal?: AbortSignal
  ): Promise<FlushArtifactsResponse>;
  health(signal?: AbortSignal): Promise<HealthResponse>;
  // Strictly greater than afterSeq; adapters may keep listening until signal aborts.
  events(afterSeq: number, signal?: AbortSignal): AsyncIterable<RunEvent>;
}
