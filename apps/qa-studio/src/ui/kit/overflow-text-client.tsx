"use client";

import { useRef, useState } from "react";

import { isCut } from "../lib/is-cut";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip";
import { cn } from "../utils";

/**
 * One line cut with "…"; when it is cut, hovering shows the whole text. A
 * child clamped to a few lines counts as cut once lines are left out.
 * `asChild` lends the tooltip to the one element given, a link or a button
 * that truncates itself, so keyboard focus opens it too; `text` is then what
 * the tooltip says.
 */
export function OverflowText({
  asChild = false,
  text,
  className,
  children,
}: Readonly<{
  asChild?: boolean;
  /** The tooltip with `asChild`, where the child is an element, not text. */
  text?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}>) {
  const ref = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => {
        const el = ref.current;
        setOpen(next && el !== null && isCut(el));
      }}
    >
      {/* Radix types the trigger as a button; the element may be any. */}
      <TooltipTrigger asChild ref={ref as React.Ref<HTMLButtonElement>}>
        {asChild ? children : <span className={cn("min-w-0 truncate", className)}>{children}</span>}
      </TooltipTrigger>
      <TooltipContent>{text ?? children}</TooltipContent>
    </Tooltip>
  );
}
