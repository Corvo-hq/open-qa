"use client";

import { useEffect, useState } from "react";

import { SKELETON_DELAY_MS, STILL_LOADING_MS } from "../lib/loading-timing";
import { STATE } from "../lib/copy";
import { cn } from "../utils";

const ROW_HEIGHT = {
  40: "min-h-10",
  48: "min-h-12",
  56: "min-h-14",
  64: "min-h-16",
  72: "min-h-18",
} as const;

export type SkeletonRowHeight = keyof typeof ROW_HEIGHT;

/**
 * One static bar. On its own (a status line under a title) it waits 300 ms
 * like the rows do; inside a skeleton that already waited, `delayMs={0}`.
 */
export function Skeleton({
  delayMs = SKELETON_DELAY_MS,
  className,
}: Readonly<{ delayMs?: number; className?: string }>) {
  const shown = useShownAfter(delayMs);
  if (!shown) return null;
  return <span aria-hidden="true" className={cn("bg-surface-2 block h-3 rounded-sm", className)} />;
}

function useShownAfter(delayMs: number) {
  const [shown, setShown] = useState(delayMs <= 0);
  useEffect(() => {
    if (delayMs <= 0) return;
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);
  return shown;
}

/**
 * Static placeholder rows the height of the rows they stand in for. Nothing
 * renders for the first 300 ms.
 */
export function SkeletonRows({
  count = 5,
  rowHeight = 56,
  delayMs = SKELETON_DELAY_MS,
  className,
}: Readonly<{
  count?: number;
  rowHeight?: SkeletonRowHeight;
  delayMs?: number;
  className?: string;
}>) {
  const shown = useShownAfter(delayMs);
  if (!shown) return null;
  return (
    <div role="status" aria-busy="true" className={className}>
      <span className="sr-only">Loading</span>
      {Array.from({ length: count }, (_, i) => (
        <div
          key={i}
          className={cn(
            "border-hairline bg-surface-1 flex flex-col justify-center gap-2 border-b px-3",
            ROW_HEIGHT[rowHeight]
          )}
        >
          <Skeleton delayMs={0} className="w-3/5" />
          <Skeleton delayMs={0} className="w-[35%]" />
        </div>
      ))}
    </div>
  );
}

/**
 * One run of a transcript while it loads, as static bars: its trigger row,
 * its work row and three lines of answer. Nothing renders for the first
 * 300 ms. `label` says what loads to a screen reader: "Loading Oct 9".
 */
export function SkeletonRun({
  delayMs = SKELETON_DELAY_MS,
  label = "Loading",
  className,
}: Readonly<{ delayMs?: number; label?: string; className?: string }>) {
  const shown = useShownAfter(delayMs);
  if (!shown) return null;
  return (
    <div role="status" aria-busy="true" className={cn("flex flex-col gap-3 px-2 py-3", className)}>
      <span className="sr-only">{label}</span>
      <Skeleton delayMs={0} className="w-[44%]" />
      <Skeleton delayMs={0} className="w-[24%]" />
      <Skeleton delayMs={0} className="w-[92%]" />
      <Skeleton delayMs={0} className="w-full" />
      <Skeleton delayMs={0} className="w-[64%]" />
    </div>
  );
}

/** "Still loading", 5 s into a load, under its skeleton. Requests give up at 15 s. */
export function StillLoading({
  delayMs = STILL_LOADING_MS,
  className,
}: Readonly<{ delayMs?: number; className?: string }>) {
  const shown = useShownAfter(delayMs);
  if (!shown) return null;
  return <p className={cn("text-small text-fg-3 px-3 py-3", className)}>{STATE.stillLoading}</p>;
}
