import { z } from "zod";
import {
  classificationIdSchema,
  classificationLabelSchema,
  classificationOriginSchema,
  classificationSchema,
  taxonomyIdentitySchema,
  type Classification,
  type ClassificationCorrection,
  type TaxonomyIdentity,
} from "./protocol";

const channelSchema = z.enum([
  "discord-qa",
  "pr-comment",
  "dashboard",
  "weekly-digest",
  "agent-quality",
  "quarantine-candidate",
]);
const categorySchema = z
  .strictObject({
    id: classificationIdSchema,
    description: z.string().trim().min(1).max(1000),
    retired: z.boolean().default(false),
    origin: classificationOriginSchema.optional(),
    evaluation: z
      .strictObject({
        minSamples: z.number().int().min(1).default(1),
        minPrecision: z.number().min(0).max(1).optional(),
      })
      .readonly()
      .optional(),
    notification: z
      .strictObject({
        owner: z.enum(["area", "flow", "infra"]),
        channels: z.array(channelSchema).min(1).max(6).readonly(),
        minFlakyStreak: z.number().int().min(1).optional(),
      })
      .readonly()
      .optional(),
  })
  .readonly();
const taxonomySchema = z
  .strictObject({
    version: classificationIdSchema,
    categories: z.array(categorySchema).min(1).max(100).readonly(),
    rules: z
      .strictObject({
        infrastructure: classificationIdSchema.optional(),
        reviewer: classificationIdSchema.optional(),
        retry: classificationIdSchema.optional(),
      })
      .readonly()
      .default(Object.freeze({})),
    minEvaluationSamples: z.number().int().min(1).default(1),
  })
  .readonly();
const projectSchema = z.strictObject({
  activeVersion: classificationIdSchema,
  versions: z.array(taxonomySchema).min(1).max(100),
});
const registrySchema = z.strictObject({
  projects: z.record(taxonomyIdentitySchema.shape.project, projectSchema),
});
export type ClassificationCategory = z.infer<typeof categorySchema>;
export type ClassificationTaxonomy = z.infer<typeof taxonomySchema>;
export type ClassificationChannel = z.infer<typeof channelSchema>;
export type ClassificationRegistryConfig = z.input<typeof registrySchema>;

export const neutralClassificationPreset = {
  version: "neutral-v1",
  categories: [
    {
      id: "product-bug",
      description: "Evidence establishes a regression in the product under test.",
      origin: "product",
      evaluation: { minSamples: 6, minPrecision: 0.8 },
      notification: { owner: "area", channels: ["discord-qa", "pr-comment"] },
    },
    {
      id: "test-case",
      description: "An intentional requirement change or a defect in the test harness.",
      origin: "harness",
      evaluation: { minSamples: 4 },
      notification: { owner: "flow", channels: ["dashboard", "weekly-digest"] },
    },
    {
      id: "env",
      description: "Provisioning, setup, health or resource failure.",
      origin: "infra",
      evaluation: { minSamples: 4 },
      notification: { owner: "infra", channels: ["discord-qa"] },
    },
    {
      id: "flaky",
      description: "A verified retry passed; the underlying cause may still be unknown.",
      evaluation: { minSamples: 4 },
      notification: { owner: "flow", channels: ["quarantine-candidate"], minFlakyStreak: 3 },
    },
    {
      id: "agent",
      description:
        "The QA harness or its reviewer could not validate the instructions and evidence.",
      origin: "judge",
      evaluation: { minSamples: 4 },
      notification: { owner: "infra", channels: ["agent-quality"] },
    },
  ],
  rules: { infrastructure: "env", reviewer: "agent", retry: "flaky" },
  minEvaluationSamples: 30,
} satisfies z.input<typeof taxonomySchema>;

export class ClassificationRegistryError extends Error {}

export interface ProjectClassificationRegistry {
  readonly project: string;
  readonly current: ClassificationTaxonomy;
  resolve(version?: string): ClassificationTaxonomy | undefined;
  requireCategory(category: string, identity?: TaxonomyIdentity): ClassificationCategory;
}

export interface ClassificationRegistry {
  forProject(project: string): ProjectClassificationRegistry;
  findProject(project: string | undefined): ProjectClassificationRegistry | undefined;
}

/** Load a JSON-compatible deployment registry. With no configuration, use the neutral preset. */
export function createClassificationRegistry(input?: unknown): ClassificationRegistry {
  const configured = input === undefined ? undefined : registrySchema.parse(input).projects;
  const neutral = projectSchema.parse({
    activeVersion: neutralClassificationPreset.version,
    versions: [neutralClassificationPreset],
  });
  for (const project of Object.values(configured ?? {})) {
    if (
      new Set(project.versions.map(({ version }) => version)).size !== project.versions.length ||
      !project.versions.some(({ version }) => version === project.activeVersion)
    )
      throw new ClassificationRegistryError("Invalid classification taxonomy versions");
    for (const version of project.versions) {
      if (new Set(version.categories.map(({ id }) => id)).size !== version.categories.length)
        throw new ClassificationRegistryError("Duplicate classification category");
      if (
        version.version === project.activeVersion &&
        version.categories.every(({ retired }) => retired)
      )
        throw new ClassificationRegistryError(
          "Active classification taxonomy requires an active category"
        );
      for (const category of Object.values(version.rules)) {
        if (!version.categories.some(({ id, retired }) => id === category && !retired))
          throw new ClassificationRegistryError(
            "Classification rule must select an active category"
          );
      }
    }
  }
  const findProject = (project: string | undefined): ProjectClassificationRegistry | undefined => {
    if (!project || !taxonomyIdentitySchema.shape.project.safeParse(project).success)
      return undefined;
    const config = configured
      ? Object.hasOwn(configured, project)
        ? configured[project]
        : undefined
      : neutral;
    if (!config) return undefined;
    const resolve = (version = config.activeVersion) =>
      config.versions.find((taxonomy) => taxonomy.version === version);
    const current = resolve()!;
    const scope: ProjectClassificationRegistry = {
      project,
      current,
      resolve,
      requireCategory(category, identity) {
        requireCurrentTaxonomy(scope, identity);
        const definition = current.categories.find(({ id }) => id === category);
        if (!definition || definition.retired)
          throw new ClassificationRegistryError("Classification category is unknown or retired");
        return definition;
      },
    };
    return Object.freeze(scope);
  };
  return {
    findProject,
    forProject(project) {
      const scope = findProject(project);
      if (!scope) throw new ClassificationRegistryError("Project has no classification taxonomy");
      return scope;
    },
  };
}

export const defaultClassificationRegistry = createClassificationRegistry();
export const defaultProjectClassification = defaultClassificationRegistry.forProject("local");

function requireCurrentTaxonomy(scope: ProjectClassificationRegistry, identity?: TaxonomyIdentity) {
  if (
    identity &&
    (identity.project !== scope.project || identity.version !== scope.current.version)
  )
    throw new ClassificationRegistryError(
      "Classification taxonomy does not match the active project and version"
    );
  return { project: scope.project, version: scope.current.version };
}

/** Validate a new effective classification and attach identity for callers using the older input shape. */
export function validateClassificationWrite(
  scope: ProjectClassificationRegistry,
  value: Classification
) {
  const parsed = classificationSchema.parse(value);
  const taxonomy = requireCurrentTaxonomy(scope, parsed.taxonomy);
  const category =
    parsed.category === null ? undefined : scope.requireCategory(parsed.category, taxonomy);
  if (parsed.source === "human")
    throw new ClassificationRegistryError("Human classifications require an audit label");
  const classifierVersion =
    parsed.classifierVersion ?? parsed.rawPrediction?.modelVersion ?? "unrecorded";
  const rawPrediction =
    parsed.rawPrediction ??
    (parsed.source === "model"
      ? {
          category: parsed.category,
          confidence: parsed.confidence,
          reason: parsed.reason,
          origin: parsed.origin,
          cause: parsed.cause,
          modelVersion: classifierVersion,
        }
      : undefined);
  return classificationSchema.parse({
    ...parsed,
    taxonomy,
    origin: parsed.origin ?? category?.origin ?? "unknown",
    cause: parsed.cause ?? "unknown",
    flakiness: parsed.flakiness ?? "unknown",
    needsReview: parsed.category === null || (parsed.needsReview ?? false),
    classifierVersion,
    ...(rawPrediction && { rawPrediction }),
  });
}

export function classificationCorrection(
  scope: ProjectClassificationRegistry,
  input: ClassificationCorrection,
  predicted: Classification | null
) {
  const category = scope.requireCategory(input.category, input.taxonomy);
  const taxonomy = requireCurrentTaxonomy(scope, input.taxonomy);
  const label = classificationLabelSchema.parse({
    ...input,
    taxonomy,
    modifiedAt: Date.now(),
    predicted,
  });
  const classification: Classification = {
    category: category.id,
    taxonomy,
    reason: label.reason,
    confidence: 1,
    source: "human",
    origin: label.origin ?? category.origin ?? "unknown",
    cause: label.cause ?? "unknown",
    flakiness: label.flakiness ?? predicted?.flakiness ?? "unknown",
    needsReview: false,
  };
  return { label, classification };
}

export function classificationStatus(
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
