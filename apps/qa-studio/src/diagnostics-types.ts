import type { environmentPresence, DoctorSummary } from "@corvo/qa-inspect/diagnostics";

export type Diagnostics = {
  state: "available" | "missing" | "unavailable" | "unsupported";
  summary: DoctorSummary | null;
  presence: ReturnType<typeof environmentPresence>;
};
