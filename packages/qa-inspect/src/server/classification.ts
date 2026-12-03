import { classificationStatus, loadClassificationRegistry } from "@corvo/qa-engine";
import { classificationLabelSchema, readClassification } from "@corvo/qa-engine/protocol";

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
