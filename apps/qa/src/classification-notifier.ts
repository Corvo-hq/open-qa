import { publicReportUrl } from "./public-report-url";
import type { BatchSummary, Notifier } from "@corvo/qa-engine";
import type { FailureCategory } from "@corvo/qa-engine/protocol";
export type ClassificationNotice = {
  runId: string;
  category: FailureCategory;
  reason?: string;
  owner: string;
  channel:
    | "discord-qa"
    | "pr-comment"
    | "dashboard"
    | "weekly-digest"
    | "agent-quality"
    | "quarantine-candidate";
  reportUrl?: string;
};
export interface ClassificationTransport {
  send(notice: ClassificationNotice): Promise<void>;
}
/** Inject transports explicitly. This module never connects to Discord or GitHub. */
export class ClassificationNotifier implements Notifier {
  constructor(
    private readonly transport: ClassificationTransport,
    private readonly infraOwner: string,
    private readonly publicReportOrigins: readonly string[] = []
  ) {}
  async notify(summary: BatchSummary) {
    for (const run of summary.runs) {
      const budgetBlocked =
        run.errorReason === "budget" && (run.verdict === "error" || run.verdict === "inconclusive");
      const category = budgetBlocked ? "env" : run.classification?.category;
      if (!category) continue;
      const owner =
        category === "product-bug"
          ? run.areaOwner
          : category === "env" || category === "agent"
            ? this.infraOwner
            : run.flowOwner;
      // Do not accidentally route an unknown feature/flow owner to infrastructure.
      if (!owner) throw new Error("Missing classification owner");
      const reportUrl = publicReportUrl(run.reportUrl, this.publicReportOrigins);
      const channels: ClassificationNotice["channel"][] =
        category === "product-bug"
          ? ["discord-qa", "pr-comment"]
          : category === "test-case"
            ? ["dashboard", "weekly-digest"]
            : category === "env"
              ? ["discord-qa"]
              : category === "agent"
                ? ["agent-quality"]
                : (run.flakyStreak ?? 0) >= 3
                  ? ["quarantine-candidate"]
                  : [];
      for (const channel of channels)
        await this.transport.send({
          runId: run.runId,
          category,
          ...(budgetBlocked && { reason: "Run budget exhausted" }),
          owner,
          channel,
          ...(reportUrl && { reportUrl }),
        });
    }
  }
}
