import type { ExecutionLane, ExecutionPlan } from "./execution-plan";
import { webEvidenceParameters, type Condition } from "./protocol";

export function invariantConditions(
  conditions: Condition[],
  lane: ExecutionLane,
  viewSpecs: ExecutionPlan["views"]
): Condition[] {
  return conditions.flatMap((condition) => {
    if (typeof condition.view === "string")
      return lane.views.includes(condition.view) ? [condition] : [];
    const surface = condition.type.split(".")[0];
    const views = lane.views.filter((name) =>
      Object.hasOwn(webEvidenceParameters, condition.type)
        ? viewSpecs[name].surface === "web"
        : surface === "web"
          ? ["web", "testapp"].includes(viewSpecs[name].surface)
          : viewSpecs[name].surface === surface
    );
    return views.length
      ? views.map((view) => ({ ...condition, view }))
      : ["db", "logs", "github", "http"].includes(surface)
        ? [condition]
        : [];
  });
}
