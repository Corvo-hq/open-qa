"use client";

import Link from "../link";
import type { LucideIcon } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip";
import { cn } from "../utils";

// The current page is --surface-3 and --fg plus a 2 × 16 --fg bar, so it
// never rests on the fill alone (DESIGN.md › Space and shape).
const BAR = "bg-fg absolute top-[calc(50%-8px)] h-4 w-0.5 rounded-[1px]";

/**
 * A sidebar link: `full` is the 36 px row with a 16 px icon, if any, and the label;
 * `rail` is the 40 px icon with the label as its accessible
 * name and a tooltip on the right. `children` go after the label: a count or
 * a dot. `detail` is what that count or dot says ("6 need you"): read after
 * the label in the sidebar, and added to the rail's name and tooltip, so the
 * count or dot itself can be hidden from screen readers.
 */
export function NavItem({
  href,
  icon: Icon,
  label,
  detail,
  active = false,
  variant = "full",
  className,
  children,
}: Readonly<{
  href: string;
  /** Only a sub-nav's `full` row goes without. */
  icon?: LucideIcon;
  label: string;
  detail?: string;
  active?: boolean;
  variant?: "full" | "rail";
  className?: string;
  children?: React.ReactNode;
}>) {
  const current = active ? ("page" as const) : undefined;
  if (variant === "full") {
    return (
      <Link
        href={href}
        aria-current={current}
        className={cn(
          "text-body text-fg-2 hover:bg-surface-2 hover:text-fg relative flex h-9 items-center gap-2 rounded-md px-2 transition-colors",
          active && "bg-surface-3 text-fg hover:bg-surface-3",
          className
        )}
      >
        {active && <span aria-hidden="true" className={cn(BAR, "left-0")} />}
        {Icon && <Icon aria-hidden="true" className="size-4 shrink-0" />}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {children}
        {detail && <span className="sr-only">{detail}</span>}
      </Link>
    );
  }
  // After the name a detail starts in lowercase: "Reports, today's report is unread".
  const after = detail && detail.charAt(0).toLowerCase() + detail.slice(1);
  const named = after ? `${label}, ${after}` : label;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Link
          href={href}
          aria-label={named}
          aria-current={current}
          className={cn(
            "text-fg-2 hover:bg-surface-2 hover:text-fg relative inline-flex size-10 shrink-0 items-center justify-center rounded-md transition-colors",
            active && "bg-surface-3 text-fg hover:bg-surface-3",
            className
          )}
        >
          {/* At the rail's left edge, 8 px out. */}
          {active && <span aria-hidden="true" className={cn(BAR, "-left-2")} />}
          {Icon && <Icon aria-hidden="true" className="size-4" />}
          {children}
        </Link>
      </TooltipTrigger>
      <TooltipContent side="right">{named}</TooltipContent>
    </Tooltip>
  );
}
