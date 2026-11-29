"use client";

import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip";
import { formatAgo, formatZoned } from "../lib/format-time";
import { cn } from "../utils";

/**
 * "4m ago" for a list column, right-aligned and at least 56 wide, with the
 * exact time and its zone ("Oct 11, 21:40 (Asia/Taipei)") in a tooltip. Both
 * are in the workspace's time zone (or `timeZone`), and the text keeps up as
 * time passes.
 */
export function RelativeTime({
  value,
  timeZone,
  now,
  className,
}: Readonly<{
  value: string | number | Date;
  timeZone: string;
  now: Date;
  className?: string;
}>) {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time
          dateTime={at.toISOString()}
          // The server renders a moment earlier than the browser hydrates.
          suppressHydrationWarning
          className={cn(
            "text-caption text-fg-3 inline-block min-w-14 text-right whitespace-nowrap tabular-nums",
            className
          )}
        >
          {formatAgo(at, { timeZone, now })}
        </time>
      </TooltipTrigger>
      <TooltipContent>{formatZoned(at, { timeZone, now })}</TooltipContent>
    </Tooltip>
  );
}
