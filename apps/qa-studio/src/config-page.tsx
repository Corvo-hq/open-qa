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
      <PageHeader title="Configuration" status="Local, read only" actions={action} />
      <SectionLayout label="Settings pages" items={settingsItems(projectId, "config")}>
        {config.state === "missing" ? (
          <EmptyState title="Config not found." hint="Restore config.yaml in the repository." />
        ) : (
          <>
            <h2 className="text-title-s mb-2 font-semibold">Project defaults</h2>
            <EffectiveSettings settings={config.settings} />
            <section
              className="border-hairline mt-8 border-t pt-6"
              aria-labelledby="targets-heading"
            >
              <h2 id="targets-heading" className="text-title-s mb-4 font-semibold">
                Targets
              </h2>
              {!config.targets.length ? (
                <EmptyState title="No targets configured." hint="Add a target in config.yaml." />
              ) : (
                <Tabs value={selected} onValueChange={onTarget}>
                  <div className="mb-4 md:hidden">
                    <Choice
                      label="Target"
                      all="Default target"
                      value={selected}
                      options={config.targets.map((item) => item.name)}
                      onChange={onTarget}
                    />
                  </div>
                  <TabsList
                    aria-label="Targets"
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
                          { label: "Target", value: item.name, source: item.source },
                          {
                            label: "URL",
                            value: item.url ?? "Not available",
                            source: `${item.source}.url`,
                          },
                          {
                            label: "Allowed hosts",
                            value: item.allow.join(", "),
                            source: `${item.source}.allow`,
                          },
                          {
                            label: "Production policy",
                            value: item.prodSafeOnly
                              ? "Only flows marked safe"
                              : "No target restriction",
                            source: item.policySource,
                          },
                        ]}
                      />
                    </TabsContent>
                  ))}
                </Tabs>
              )}
            </section>
          </>
        )}
      </SectionLayout>
    </>
  );
}
