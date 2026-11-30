"use client";
import { useEffect, useState } from "react";
import { CirclePlay, Layers, Settings, PanelLeft } from "lucide-react";
import { Sidebar } from "@/ui/shell/sidebar";
import { Rail } from "@/ui/shell/rail";
import { PhoneTabBar } from "@/ui/shell/phone-tab-bar";
import { PhoneTopBar } from "@/ui/shell/phone-top-bar";
import { PhoneBackBar } from "@/ui/shell/phone-back-bar";
import { NavItem } from "@/ui/kit/nav-item";
import { IconButton } from "@/ui/components/icon-button";
import { ThemeToggle } from "./theme-buttons";
import { cn } from "@/ui/utils";
import { studioUrl, type StudioSection } from "./urls";

export function StudioShell({
  projectId,
  section,
  executionEnabled = false,
  children,
  detail,
}: {
  projectId: string;
  section: StudioSection;
  executionEnabled?: boolean;
  children: React.ReactNode;
  detail?: { title: string; backLabel: string; onBack: () => void; actions?: React.ReactNode };
}) {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    const stored = localStorage.getItem("cv-studio-sidebar");
    if (stored === "collapsed") queueMicrotask(() => setCollapsed(true));
    function key(event: KeyboardEvent) {
      if (
        event.target instanceof HTMLElement &&
        (event.target.closest("input,textarea,select,[contenteditable=true]") ||
          event.defaultPrevented)
      )
        return;
      if ((event.ctrlKey || event.metaKey) && event.key === "b") {
        event.preventDefault();
        setCollapsed((value) => {
          localStorage.setItem("cv-studio-sidebar", value ? "expanded" : "collapsed");
          return !value;
        });
      }
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const items = [
    { section: "runs", label: "Runs", icon: CirclePlay },
    { section: "flows", label: "Flows", icon: Layers },
    { section: "settings", label: "Settings", icon: Settings },
  ] as const;
  const tabs = items.map((item) => ({
    ...item,
    href: studioUrl(projectId, item.section, item.section === "settings" ? "config" : undefined),
    active: section === item.section,
  }));
  const toggle = (
    <IconButton
      label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
      onClick={() =>
        setCollapsed((value) => {
          localStorage.setItem("cv-studio-sidebar", value ? "expanded" : "collapsed");
          return !value;
        })
      }
    >
      <PanelLeft />
    </IconButton>
  );
  return (
    <div className="min-h-dvh">
      <a
        href="#main"
        className="bg-canvas text-fg fixed top-2 left-2 z-50 -translate-y-20 rounded-md px-4 py-3 focus:translate-y-0"
      >
        Skip to content
      </a>
      <aside
        className={cn("fixed inset-y-0 left-0 hidden w-58 xl:block", collapsed && "xl:hidden")}
      >
        <Sidebar
          label="Project navigation"
          switcher={
            <div className="min-w-0 flex-1 px-2 py-4">
              <p className="text-title-s font-semibold">open-qa</p>
              <p className="text-small text-fg-2 truncate" title={projectId}>
                {projectId}
              </p>
            </div>
          }
          toggle={toggle}
          status={
            <p className="text-caption text-fg-3 px-2 pb-6">
              {executionEnabled ? "Local runs enabled" : "Local, read only"}
            </p>
          }
          navigation={
            <div className="flex-1 space-y-1">
              {tabs.map((tab) => (
                <NavItem key={tab.href} {...tab} />
              ))}
            </div>
          }
          account={<ThemeToggle />}
        />
      </aside>
      <aside
        className={cn(
          "fixed inset-y-0 left-0 hidden w-14 md:block xl:hidden",
          collapsed && "xl:block"
        )}
      >
        <Rail
          label="Project navigation"
          switcher={
            <span className="text-small font-semibold" aria-label="open-qa" title="open-qa">
              oq
            </span>
          }
          toggle={toggle}
          navigation={
            <div className="flex flex-1 flex-col gap-2">
              {tabs.map((tab) => (
                <NavItem key={tab.href} {...tab} variant="rail" />
              ))}
            </div>
          }
          account={<ThemeToggle />}
        />
      </aside>
      <div
        className={cn("studio-content relative md:ml-14 xl:ml-58", collapsed && "xl:ml-14")}
        data-phone-bar={detail ? "back" : "tabs"}
      >
        {detail ? (
          <PhoneBackBar
            {...detail}
            className={cn(
              "sticky top-0 z-30 md:hidden",
              detail.actions ? "grid-cols-[44px_minmax(0,1fr)] pr-44" : "pr-20"
            )}
          />
        ) : (
          <PhoneTopBar
            className="sticky top-0 z-30 md:hidden"
            switcher={<span className="text-small text-fg-2 px-3">open-qa</span>}
          />
        )}
        <div className="bg-canvas absolute top-1 right-2 z-40 flex items-center max-md:fixed">
          {detail?.actions && <div className="md:hidden">{detail.actions}</div>}
          <div className="md:hidden">
            <ThemeToggle />
          </div>
        </div>
        <main id="main" tabIndex={-1} className="px-4 pb-12 md:px-6 xl:px-8">
          {children}
        </main>
        {!detail && <PhoneTabBar label="Project tabs" items={tabs} className="md:hidden" />}
      </div>
    </div>
  );
}
