import { loadClassificationRegistry, type ProjectClassificationRegistry } from "@corvo/qa-engine";
import {
  classificationLabelSchema,
  readClassification,
  type Classification,
} from "@corvo/qa-engine/protocol";

export function readClassificationHistory(raw: unknown, audit: unknown, project?: string) {
  const classification = readClassification(raw);
  const labels = Array.isArray(audit)
    ? audit.flatMap((item) => {
        const parsed = classificationLabelSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  if (!classification) return { classification, labels, status: "not-recorded" as const };
  const projectId = project ?? classification.taxonomy?.project ?? "local";
  let scope;
  try {
    scope = loadClassificationRegistry().findProject(projectId);
  } catch {
    // An unavailable deployment registry does not prevent inspection of stored runs.
  }
  return { classification, labels, status: classificationStatus(scope, classification) };
}
export type ClassificationHistory = ReturnType<typeof readClassificationHistory>;

function classificationStatus(
  scope: ProjectClassificationRegistry | undefined,
  value: Classification
) {
  if (value.category === null) return "needs-review";
  if (!value.taxonomy) {
    const category = scope?.current.categories.find(({ id }) => id === value.category);
    return category?.retired ? "retired" : category ? "unversioned" : "unknown";
  }
  if (!scope || scope.project !== value.taxonomy.project) return "unknown";
  const category = scope
    .resolve(value.taxonomy.version)
    ?.categories.find(({ id }) => id === value.category);
  if (!category) return "unknown";
  const current = scope.current.categories.find(({ id }) => id === value.category);
  return category.retired || !current || current.retired ? "retired" : "active";
}
