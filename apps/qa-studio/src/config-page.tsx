"use client";
import { useEffect, type ReactNode, type MouseEvent } from "react";
import Link from "@/ui/link";
import { ChevronRight, Settings } from "lucide-react";
import { PageHeader } from "@/ui/kit/page-header";
import { EmptyState } from "@/ui/kit/empty-state";
import { PhoneList, PhoneRow } from "@/ui/kit/phone-row";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/ui/kit/tabs";
import { SectionLayout } from "@/ui/shell/section-layout";
import { Choice, EffectiveSettings } from "./catalog-controls";
import type { Configuration } from "./catalog-types";
import { SETTINGS_PAGES, settingsItems } from "./settings-nav";
import { studioUrl } from "./urls";

export function SettingsIndex({ projectId }: { projectId: string }) {
  const href = studioUrl(projectId, "settings", "config");
  useEffect(() => {
    try {
      const saved = JSON.parse(
        sessionStorage.getItem(`studio-settings-return:${projectId}`) ?? "null"
      );
      if (!saved) return;
      const frame = requestAnimationFrame(() => {
        [...document.querySelectorAll<HTMLAnchorElement>("main a")]
          .find((link) => link.getAttribute("href") === saved.href && link.getClientRects().length)
          ?.focus({ preventScroll: true });
        window.scrollTo(0, saved.scroll);
      });
      return () => cancelAnimationFrame(frame);
    } catch {
      /* Browser storage is optional. */
    }
  }, [projectId, href]);
  function remember(event: MouseEvent<HTMLDivElement>) {
    const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a");
    if (!anchor?.getAttribute("href")?.startsWith(studioUrl(projectId, "settings") + "/")) return;
    try {
      sessionStorage.setItem(
        `studio-settings-return:${projectId}`,
        JSON.stringify({ scroll: window.scrollY, href: anchor.getAttribute("href") })
      );
    } catch {
      /* Browser storage is optional. */
    }
  }
  return (
    <div onClickCapture={remember}>
      <PageHeader title="Settings" status="Local, read only" />
      <SectionLayout label="Settings pages" items={settingsItems(projectId)}>
        <p className="text-body text-fg-2 mb-4">
          View configuration, environment and runtime diagnostics. Change configuration in the
          repository.
        </p>
        <div className="hidden md:block">
          {SETTINGS_PAGES.map((page) => (
            <Link
              key={page.id}
              href={studioUrl(projectId, "settings", page.id)}
              className="border-hairline hover:bg-surface-2 text-body flex min-h-18 items-center justify-between gap-4 border-b py-4 font-medium"
            >
              {page.title}
              <ChevronRight aria-hidden="true" className="text-fg-3 size-4" />
            </Link>
          ))}
        </div>
        <PhoneList className="md:hidden">
          {SETTINGS_PAGES.map((page) => (
            <PhoneRow
              key={page.id}
              icon={<Settings aria-hidden="true" className="text-fg-3 size-4" />}
              title={page.title}
              href={studioUrl(projectId, "settings", page.id)}
              meta={page.description}
              trailing={<ChevronRight aria-hidden="true" className="text-fg-3 size-4" />}
            />
          ))}
        </PhoneList>
      </SectionLayout>
    </div>
  );
}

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
        title="Config"
        status="Local, read only"
        actions={action}
        back={{ href: studioUrl(projectId, "settings"), label: "Settings" }}
      />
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
