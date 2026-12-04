import type { ProviderReference } from "../providers";
import type { FlowSpec } from "../flow";

export type Placement = "local-host" | "e2b";
export interface ProvisionSpec {
  runId: string;
  placement: Placement;
  actors: readonly string[];
  providers?: readonly ProviderReference[];
  views?: readonly Pick<FlowSpec["views"][string], "surface">[];
}
export interface StageHandle {
  endpoint: string;
  placement: Placement;
  conductorToken: string;
  image?: { template: string; digest?: string };
  /** Ephemeral read-only screen capability; never persist in run artifacts. */
  screenAccess?: { url: string; token: string };
  actorTokens: Readonly<Record<string, string>>;
  // Cleanup may run more than once after an error or cancellation.
  asyncDispose(): Promise<void>;
}
export interface Executor {
  // The signal owns the stage lifetime, including after provision resolves.
  provision(spec: ProvisionSpec, signal?: AbortSignal): Promise<StageHandle>;
}
