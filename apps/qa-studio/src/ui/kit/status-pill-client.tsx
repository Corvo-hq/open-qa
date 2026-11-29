"use client";

import Link from "../link";
import type { LucideIcon } from "lucide-react";

import { PILL_CLASS } from "../lib/pill-class";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip";
import { cn } from "../utils";

import { Dot, type DotTone } from "./dot";
import { OverflowText } from "./overflow-text";

export type PillTone = "info" | "success" | "warning" | "danger" | "neutral";

const WORD: Record<PillTone, string> = {
  info: "text-fg",
  success: "text-fg",
  warning: "text-fg",
  danger: "text-fg",
  neutral: "text-fg-2",
};

const ICON: Record<PillTone, string> = {
  info: "text-info",
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  neutral: "text-fg-3",
};

const DOT: Record<PillTone, DotTone> = {
  info: "info",
  success: "success",
  warning: "warning",
  danger: "danger",
  neutral: "muted",
};

/** The pill's icon in its tone, 14 px unless `className` sizes it (a phone row's is 18). */
export function PillIcon({
  tone,
  icon: Icon,
  className,
}: Readonly<{
  tone: PillTone;
  icon: LucideIcon | "dot";
  className?: string;
}>) {
  if (Icon === "dot") {
    return <Dot tone={DOT[tone]} className="mx-[3px]" />;
  }
  return <Icon aria-hidden="true" className={cn("size-3.5 shrink-0", ICON[tone], className)} />;
}

/**
 * A status: a 14 px icon (or the 8 px live dot) and a word, with an optional
 * detail after it, such as a timer ("Running 12:04"). A `tooltip` makes the
 * pill focusable, so the keyboard reaches what the pointer does; with `href`
 * as well the pill is a link, so on a row that opens something a click on it
 * still does. On an investigation row, which is one Tab stop, `focusable`
 * false keeps the tooltip for the pointer only. Without a tooltip, a pill
 * cut short by its column shows its whole text on hover.
 */
export function StatusPill({
  tone = "neutral",
  icon,
  label,
  detail,
  tooltip,
  href,
  focusable = true,
  className,
}: Readonly<{
  tone?: PillTone;
  icon: LucideIcon | "dot";
  label: string;
  detail?: React.ReactNode;
  tooltip?: React.ReactNode;
  href?: string;
  focusable?: boolean;
  className?: string;
}>) {
  const text = (
    <>
      {label}
      {detail != null && <> {detail}</>}
    </>
  );
  const pillClass = cn(PILL_CLASS, WORD[tone], className);
  if (!tooltip) {
    return (
      <span className={pillClass}>
        <PillIcon tone={tone} icon={icon} />
        <OverflowText>{text}</OverflowText>
      </span>
    );
  }
  const body = (
    <>
      <PillIcon tone={tone} icon={icon} />
      <span className="min-w-0 truncate">{text}</span>
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {href ? (
          <Link href={href} tabIndex={focusable ? undefined : -1} className={pillClass}>
            {body}
          </Link>
        ) : (
          <span tabIndex={focusable ? 0 : undefined} className={pillClass}>
            {body}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}
