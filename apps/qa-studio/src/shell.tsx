"use client";
import { useEffect, useRef, useState } from "react";
import { CirclePlay, Layers, Settings, PanelLeft, Palette } from "lucide-react";
import Link from "@/ui/link";
import { Sidebar } from "@/ui/shell/sidebar";
import { Rail } from "@/ui/shell/rail";
import { PhoneTabBar } from "@/ui/shell/phone-tab-bar";
import { PhoneTopBar } from "@/ui/shell/phone-top-bar";
import { PhoneBackBar } from "@/ui/shell/phone-back-bar";
import { NavItem } from "@/ui/kit/nav-item";
import { Button } from "@/ui/components/button";
import { IconButton } from "@/ui/components/icon-button";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from "@/ui/components/dialog";
import { ThemeButtons } from "./theme-buttons";
import { cn } from "@/ui/utils";
import { studioUrl, type StudioSection } from "./urls";

export function StudioShell({
  projectId,
  section,
  children,
  detail,
}: {
  projectId: string;
  section: StudioSection;
  children: React.ReactNode;
  detail?: { title: string; backLabel: string; onBack: () => void; actions?: React.ReactNode };
}) {
  const [menu, setMenu] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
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
      if (event.key === "?") {
        event.preventDefault();
        setMenu(true);
      }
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
    href: studioUrl(projectId, item.section),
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
  const menuControl = (
    <Dialog open={menu} onOpenChange={setMenu}>
      <DialogTrigger asChild>
        <Button ref={menuButton} variant="ghost" className="min-h-11">
          Menu
        </Button>
      </DialogTrigger>
      <DialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          menuButton.current?.focus();
        }}
      >
        <DialogTitle>Studio menu</DialogTitle>
        <DialogDescription>Appearance and keyboard shortcuts</DialogDescription>
        <ThemeButtons />
        <Link
          href={studioUrl(projectId, "design")}
          onClick={() => setMenu(false)}
          className="text-body text-fg inline-flex min-h-11 items-center gap-2"
        >
          <Palette aria-hidden="true" className="size-4" />
          Design
        </Link>
        <h2 className="text-title-s font-semibold">Keyboard shortcuts</h2>
        <dl className="text-body grid grid-cols-2 gap-3">
          <dt>Open this menu</dt>
          <dd>?</dd>
          <dt>Toggle sidebar</dt>
          <dd>Ctrl or ⌘ B</dd>
          <dt>Close dialog</dt>
          <dd>Escape</dd>
        </dl>
      </DialogContent>
    </Dialog>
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
              <p className="text-title-s font-semibold">open-qa Studio</p>
              <p className="text-small text-fg-2 truncate" title={projectId}>
                {projectId}
              </p>
            </div>
          }
          toggle={toggle}
          status={<p className="text-caption text-fg-3 px-2 pb-6">Local, read only</p>}
          navigation={
            <div className="flex-1 space-y-1">
              {tabs.map((tab) => (
                <NavItem key={tab.href} {...tab} />
              ))}
            </div>
          }
          account={
            <NavItem
              href={studioUrl(projectId, "design")}
              label="Design"
              icon={Palette}
              active={section === "design"}
            />
          }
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
          switcher={<span className="text-small font-semibold">C</span>}
          toggle={toggle}
          navigation={
            <div className="flex flex-1 flex-col gap-2">
              {tabs.map((tab) => (
                <NavItem key={tab.href} {...tab} variant="rail" />
              ))}
            </div>
          }
          account={
            <NavItem
              href={studioUrl(projectId, "design")}
              label="Design"
              icon={Palette}
              variant="rail"
              active={section === "design"}
            />
          }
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
            switcher={<span className="text-small text-fg-2 px-3">open-qa Studio</span>}
          />
        )}
        <div className="bg-canvas absolute top-1 right-2 z-40 flex items-center max-md:fixed">
          {detail?.actions && <div className="md:hidden">{detail.actions}</div>}
          {menuControl}
        </div>
        <main id="main" tabIndex={-1} className="px-4 pb-12 md:px-6 xl:px-8">
          {children}
        </main>
        {!detail && <PhoneTabBar label="Project tabs" items={tabs} className="md:hidden" />}
      </div>
    </div>
  );
}
