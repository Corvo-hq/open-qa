"use client";
import { type ReactNode } from "react";
import { PageHeader } from "@/ui/kit/page-header";
import { EmptyState } from "@/ui/kit/empty-state";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/ui/kit/tabs";
import { SectionLayout } from "@/ui/shell/section-layout";
import { Choice, EffectiveSettings } from "./catalog-controls";
import type { Configuration } from "./catalog-types";
import { settingsItems } from "./settings-nav";

export function ConfigPage({
  projectId,
  config,
  target,
  onTarget,
  action,
}: {
  projectId: string;
  config: Configuration;
  target: string;
  onTarget: (target: string) => void;
  action?: ReactNode;
}) {
  const selected =
    config.targets.find((item) => item.name === target)?.name ?? config.targets[0]?.name ?? "";
  return (
    <>
      <PageHeader
        title="Configuration"
        status="Read from config.yaml. Edit settings in your repository."
        actions={action}
      />
      <SectionLayout label="Settings pages" items={settingsItems(projectId, "config")}>
        {config.state === "missing" ? (
          <EmptyState title="Config not found." hint="Restore config.yaml in the repository." />
        ) : (
          <>
            <h2 className="text-title-s mb-2 font-semibold">Project</h2>
            <EffectiveSettings
              settings={config.settings.filter((setting) =>
                ["Project", "Time zone"].includes(setting.label)
              )}
            />
            <section
              className="border-hairline mt-8 border-t pt-6"
              aria-labelledby="targets-heading"
            >
              <h2 id="targets-heading" className="text-title-s mb-4 font-semibold">
                Test environments
              </h2>
              {!config.targets.length ? (
                <EmptyState title="No targets configured." hint="Add a target in config.yaml." />
              ) : (
                <Tabs value={selected} onValueChange={onTarget}>
                  <div className="mb-4 md:hidden">
                    <Choice
                      label="Test environment"
                      all="Default environment"
                      value={selected}
                      options={config.targets.map((item) => item.name)}
                      onChange={onTarget}
                    />
                  </div>
                  <TabsList
                    aria-label="Test environments"
                    className="border-hairline mb-4 border-b max-md:hidden"
                  >
                    {config.targets.map((item) => (
                      <TabsTrigger value={item.name} key={item.name}>
                        {item.name}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                  {config.targets.map((item) => (
                    <TabsContent key={item.name} value={item.name}>
                      <EffectiveSettings
                        settings={[
                          { label: "Test environment", value: item.name, source: item.source },
                          {
                            label: "URL",
                            value: item.url ?? "Not available",
                            source: `${item.source}.url`,
                          },
                          {
                            label: "Require production-safe flows",
                            value: item.prodSafeOnly
                              ? "Only flows marked safe"
                              : "No target restriction",
                            source: item.policySource,
                          },
                        ]}
                      />
                      <details className="my-4">
                        <summary className="min-h-11 cursor-pointer font-medium">
                          Connection details
                        </summary>
                        <p className="text-small text-fg-2">
                          Hosts and resources available to flows in this environment.
                        </p>
                        <EffectiveSettings
                          settings={[
                            {
                              label: "Allowed hosts",
                              value: item.allow.join(", "),
                              source: `${item.source}.allow`,
                            },
                            ...[
                              ["Access mode", item.access ?? "None configured", "access"],
                              [
                                "Connected resources",
                                item.resources.join(", ") || "None configured",
                                "systems",
                              ],
                              [
                                "Secret binding names",
                                item.bindings.join(", ") || "None configured",
                                "systems.secrets",
                              ],
                              ["Deployed revision", item.revision ?? "Not configured", "revision"],
                            ].map(([label, value, field]) => ({
                              label,
                              value,
                              source: item.source + "." + field,
                            })),
                          ]}
                        />
                      </details>
                    </TabsContent>
                  ))}
                </Tabs>
              )}
            </section>
            <section className="border-hairline mt-8 border-t pt-6">
              <h2 className="text-title-s mb-2 font-semibold">Execution defaults</h2>
              <p className="text-small text-fg-2">
                Suites and flows can override these project settings.
              </p>
              {config.settings.some(
                (setting) => !["Project", "Time zone"].includes(setting.label)
              ) ? (
                <EffectiveSettings
                  settings={config.settings.filter(
                    (setting) => !["Project", "Time zone"].includes(setting.label)
                  )}
                />
              ) : (
                <p className="text-body mt-2">No project overrides configured.</p>
              )}
            </section>
          </>
        )}
      </SectionLayout>
    </>
  );
}
