import type { projectStatus } from "@corvo/qa-inspect";
import type { FlowLifecycle } from "@corvo/qa-engine";
export type Setting = { label: string; value: string; source: string };
export type FlowHistory = {
  id: string;
  startedAt: number;
  status: Omit<ReturnType<typeof projectStatus>, "sources">;
};
export type FlowDefinition = {
  status?: FlowLifecycle;
  kind: "steps" | "program";
  name: string;
  story: string;
  source: string;
  tags: string[];
  tagSources: string[];
  prod: "never" | "safe";
  steps: { id: string; action: string; actors: string[]; after: string[]; checks: string[] }[];
  actors: { name: string; role: string; views: string[] }[];
  views: { name: string; surface: string; owner: string; url: string | null }[];
  settings: Setting[];
};
export type CatalogFlow = {
  id: string;
  key: string;
  source: string | null;
  suite: string;
  definition: FlowDefinition | null;
  problem: string | null;
  history: FlowHistory[];
};
export type Catalog = {
  state: "missing" | "available";
  flows: CatalogFlow[];
  targets: { name: string; prodSafeOnly: boolean }[];
  timeZone: string;
  historyPartial: boolean;
  lifecycle?: "database" | "files" | "unavailable";
};
export type Configuration = {
  state: "missing" | "available";
  settings: Setting[];
  targets: {
    name: string;
    url: string | null;
    allow: string[];
    access: string | null;
    revision: string | null;
    resources: string[];
    bindings: string[];
    prodSafeOnly: boolean;
    policySource: string;
    source: string;
  }[];
};
