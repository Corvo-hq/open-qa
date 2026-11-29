"use client";

import * as React from "react";
import { Check } from "lucide-react";
import { ToggleGroup as ToggleGroupPrimitive } from "radix-ui";

import { cn } from "../utils";

/**
 * Two or three mutually exclusive choices, 32 tall; below 768 px it fills its
 * column, its segments share the width, at least 44 to a thumb, and a long
 * label wraps. Radix's single toggle group is a radiogroup with arrow-key
 * focus; it can also be cleared by clicking the chosen segment, which a
 * segmented control must not allow.
 */
function SegmentedControl({
  value,
  onValueChange,
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof ToggleGroupPrimitive.Root>,
  "type" | "value" | "defaultValue" | "onValueChange"
> & {
  value: string;
  onValueChange: (value: string) => void;
}) {
  return (
    <ToggleGroupPrimitive.Root
      type="single"
      data-slot="segmented-control"
      value={value}
      onValueChange={(next) => {
        if (next) onValueChange(next);
      }}
      className={cn(
        "border-hairline-strong bg-surface-1 inline-flex max-w-full flex-wrap gap-0.5 rounded-md border p-0.5 max-md:flex max-md:w-full",
        className
      )}
      {...props}
    />
  );
}

// The chosen segment is --surface-3 plus a 1 px --fg-3 inset border and a
// check, so it never rests on the fill alone (DESIGN.md › Space and shape).
function SegmentedControlItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot="segmented-control-item"
      className={cn(
        "group text-small text-fg-2 inline-flex h-6.5 cursor-pointer items-center gap-1.5 rounded-sm px-2.5 font-medium whitespace-nowrap transition-colors",
        "max-md:tap-target max-md:h-auto max-md:min-h-10 max-md:flex-1 max-md:justify-center max-md:py-1 max-md:text-center max-md:whitespace-normal",
        "hover:bg-surface-2 hover:text-fg",
        "data-[state=on]:bg-surface-3 data-[state=on]:text-fg data-[state=on]:shadow-[inset_0_0_0_1px_var(--fg-3)]",
        "disabled:text-fg-disabled disabled:cursor-not-allowed disabled:bg-transparent",
        className
      )}
      {...props}
    >
      <Check aria-hidden="true" className="hidden size-3.5 shrink-0 group-data-[state=on]:block" />
      {children}
    </ToggleGroupPrimitive.Item>
  );
}

export { SegmentedControl, SegmentedControlItem };
