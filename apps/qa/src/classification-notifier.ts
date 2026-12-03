import { publicReportUrl } from "./public-report-url";
import {
  loadClassificationRegistry,
  type BatchSummary,
  type Notifier,
  type ProjectClassificationRegistry,
} from "@corvo/qa-engine";
import type { FailureCategory } from "@corvo/qa-engine/protocol";

export type ClassificationNotice = {
  runId: string;
  category: FailureCategory;
  reason?: string;
  owner: string;
  channel: string;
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
    private readonly publicReportOrigins: readonly string[] = [],
    private readonly scope?: ProjectClassificationRegistry
  ) {}
  async notify(summary: BatchSummary) {
    const registry = this.scope ? undefined : loadClassificationRegistry();
    for (const run of summary.runs) {
      const budgetBlocked =
        run.errorReason === "budget" && (run.verdict === "error" || run.verdict === "inconclusive");
      const classification = run.classification;
      const scope =
        this.scope ?? registry?.findProject(classification?.taxonomy?.project ?? "local");
      if (!scope) continue;
      const taxonomy = classification?.taxonomy;
      const recorded = classification?.category;
      if (taxonomy && taxonomy.project !== scope.project) continue;
      if (recorded != null) {
        if (!scope.current.categories.some(({ id, retired }) => id === recorded && !retired))
          continue;
        if (
          taxonomy &&
          !scope
            .resolve(taxonomy.version)
            ?.categories.some(({ id, retired }) => id === recorded && !retired)
        )
          continue;
      }
      const category = budgetBlocked
        ? scope.current.rules.infrastructure
        : classification?.category;
      const route = scope.current.categories.find(
        ({ id, retired }) => id === category && !retired
      )?.notification;
      if (!category || !route || (run.flakyStreak ?? 0) < (route.minFlakyStreak ?? 0)) continue;
      const owner =
        route.owner === "infra"
          ? this.infraOwner
          : route.owner === "area"
            ? run.areaOwner
            : run.flowOwner;
      if (!owner) throw new Error("Missing classification owner");
      const reportUrl = publicReportUrl(run.reportUrl, this.publicReportOrigins);
      for (const channel of route.channels)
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
