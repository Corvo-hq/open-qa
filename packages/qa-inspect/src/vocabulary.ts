type Tone = "info" | "success" | "warning" | "danger" | "neutral";
type StatusIcon = "clock" | "dot" | "circle-x" | "circle-help" | "circle-alert";

export type QaStatusIcon = StatusIcon | "check" | "circle-stop" | "circle";

export const QA_STATUS = {
  queued: { word: "Queued", tone: "neutral", icon: "clock" },
  preparing: { word: "Preparing", tone: "info", icon: "dot" },
  running: { word: "Running", tone: "info", icon: "dot" },
  checking: { word: "Checking", tone: "info", icon: "dot" },
  "cleaning-up": { word: "Cleaning up", tone: "info", icon: "dot" },
  explored: { word: "Explored", tone: "neutral", icon: "check" },
  passed: { word: "Passed", tone: "success", icon: "check" },
  failed: { word: "Failed", tone: "danger", icon: "circle-x" },
  error: { word: "Error", tone: "danger", icon: "circle-x" },
  inconclusive: { word: "Inconclusive", tone: "neutral", icon: "circle-help" },
  canceled: { word: "Canceled", tone: "neutral", icon: "circle-stop" },
  incomplete: { word: "Incomplete", tone: "neutral", icon: "circle-help" },
  "result-unavailable": { word: "Result unavailable", tone: "neutral", icon: "circle-help" },
  "not-started": { word: "Not started", tone: "neutral", icon: "circle" },
  unknown: { word: "Unknown", tone: "neutral", icon: "circle-help" },
  inconsistent: { word: "Data inconsistent", tone: "neutral", icon: "circle-alert" },
} as const satisfies Record<string, { word: string; tone: Tone; icon: QaStatusIcon }>;

// A repair is evidence, independent of the final run verdict.
export const QA_HEALED = { word: "Healed", tone: "neutral", icon: "check" } as const satisfies {
  word: string;
  tone: Tone;
  icon: QaStatusIcon;
};
