import { ProviderRegistry, type ExecutionPlan, type QaConfig } from "@corvo/qa-engine";
import {
  discordToolNames,
  emailToolNames,
  pageToolNames,
  telegramToolNames,
  systemConfigSchema,
  type SystemConfig,
} from "@corvo/qa-engine/protocol";

type Settings = NonNullable<QaConfig["targets"]>[string]["systems"];

export function systemSecretValues(systems?: SystemConfig): string[] {
  return [
    ...Object.values(systems?.secrets ?? {}),
    systems?.db?.token,
    systems?.logs?.accessToken,
    systems?.github?.token,
  ].filter((value): value is string => !!value);
}

export function resolveSystems(
  target: SystemConfig["target"],
  settings: Settings,
  env: NodeJS.ProcessEnv,
  plan?: ExecutionPlan
): SystemConfig | undefined {
  if (!settings) return undefined;
  if (target === "prod" && settings.db) throw new Error("DB surface is unavailable on prod");
  const db =
    !plan ||
    plan.expectAlways.some((condition) => condition.type.startsWith("db.")) ||
    plan.lanes.some(
      (lane) =>
        lane.spec.tools?.includes("db") ||
        lane.steps.some(
          (step) =>
            step.expect.some((condition) => condition.type.startsWith("db.")) ||
            (typeof step.waitFor === "object" && step.waitFor.type.startsWith("db."))
        )
    )
      ? settings.db
      : undefined;
  let missingResource: string | undefined;
  try {
    const resources: Record<string, unknown> =
      db || settings.logs || settings.github ? JSON.parse(env.QA_RESOURCES ?? "{}") : {};
    const resource = (name: string) => {
      if (!Object.hasOwn(resources, name)) {
        missingResource = name;
        throw new Error("Missing resource");
      }
      return resources[name];
    };
    return systemConfigSchema.parse({
      target,
      ...(db && { db: resource(db) }),
      ...(settings.logs && { logs: resource(settings.logs) }),
      ...(settings.github && { github: resource(settings.github) }),
      ...(settings.secrets && {
        secrets: Object.fromEntries(
          Object.entries(settings.secrets).map(([name, key]) => [name, env[key]])
        ),
      }),
    });
  } catch {
    throw new Error(
      `Invalid or missing system resources${missingResource ? `: missing resource ${missingResource}` : ""}; check target.systems and QA_RESOURCES`
    );
  }
}

export function actorPermissions(
  plan: ExecutionPlan,
  providers = new ProviderRegistry()
): Record<string, string[]> {
  return Object.fromEntries(
    plan.lanes.map((lane) => [
      lane.actor,
      [
        ...pageToolNames,
        ...(lane.views.some((view) => plan.views[view]?.surface === "telegram")
          ? telegramToolNames
          : []),
        ...(lane.views.some((view) => plan.views[view].surface === "discord")
          ? discordToolNames
          : []),
        ...(lane.views.some((view) => plan.views[view].surface === "email") ? emailToolNames : []),
        ...(lane.spec.tools ?? []).flatMap((tool) => providers.commandsFor("tool", tool)),
        ...lane.views.flatMap((view) => providers.commandsFor("surface", plan.views[view].surface)),
      ],
    ])
  );
}
