"use client";

import * as React from "react";
import { Tabs as TabsPrimitive } from "radix-ui";

import { cn } from "../utils";

export const Tabs = TabsPrimitive.Root;
export const TabsContent = TabsPrimitive.Content;

export function TabsList({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      className={cn("flex flex-wrap items-end gap-x-5 gap-y-1", className)}
      {...props}
    />
  );
}

/**
 * A tab, 32 tall: the label and an optional count in --fg-3. The current tab
 * is --fg with a 2 px --fg bar along its bottom; the others are --fg-2.
 */
export function TabsTrigger({
  count,
  className,
  children,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger> & {
  count?: React.ReactNode;
}) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        "text-body text-fg-2 inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 font-medium whitespace-nowrap shadow-[inset_0_-2px_0_transparent] transition-colors",
        "hover:text-fg data-[state=active]:text-fg data-[state=active]:shadow-[inset_0_-2px_0_var(--fg)]",
        "disabled:text-fg-disabled disabled:cursor-not-allowed",
        className
      )}
      {...props}
    >
      {children}
      {count != null && <span className="text-fg-3 font-normal tabular-nums">{count}</span>}
    </TabsPrimitive.Trigger>
  );
}
