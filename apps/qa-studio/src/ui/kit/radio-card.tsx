"use client";

import * as React from "react";
import { RadioGroup as RadioGroupPrimitive } from "radix-ui";

import { RADIO_DOT } from "../lib/radio-dot";
import { Tooltip, TooltipContent, TooltipTrigger } from "../components/tooltip";
import { cn } from "../utils";

/** Cards side by side, at least 200 wide, wrapping on narrow screens. */
export function RadioCardGroup({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return (
    <RadioGroupPrimitive.Root
      className={cn(
        "grid grid-cols-[repeat(auto-fit,minmax(min(200px,100%),1fr))] gap-3",
        className
      )}
      {...props}
    />
  );
}

/**
 * A choice with a title and one line of description, such as a permissions
 * preset (232 × 72). The chosen card is --surface-3 with a 1 px --fg-3 border
 * and a filled dot, so it never rests on the fill alone (DESIGN.md › Space
 * and shape). With `disabledReason` it can't be picked but stays focusable
 * and says why in a tooltip; the chosen one still reads as chosen.
 */
export function RadioCard({
  title,
  description,
  tag,
  disabledReason,
  className,
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof RadioGroupPrimitive.Item>, "title"> & {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** A `Tag` after the title, such as "Default". */
  tag?: React.ReactNode;
  /** Why it can't be picked: "Admins only". */
  disabledReason?: string;
}) {
  const item = (
    <RadioGroupPrimitive.Item
      className={cn(
        "group border-hairline-strong bg-surface-1 flex min-h-18 w-full cursor-pointer items-start gap-2.5 rounded-lg border px-3.5 py-3 text-left transition-colors",
        "not-aria-disabled:hover:bg-surface-2 data-[state=checked]:border-fg-3 data-[state=checked]:bg-surface-3",
        "disabled:text-fg-disabled aria-disabled:text-fg-2 disabled:cursor-not-allowed disabled:bg-transparent aria-disabled:cursor-not-allowed",
        className
      )}
      {...props}
      // Arrow keys pick a card by clicking it, so a held click keeps the choice.
      {...(disabledReason
        ? {
            "aria-disabled": true,
            onClick: (event: React.MouseEvent<HTMLButtonElement>) => event.preventDefault(),
          }
        : { onClick })}
    >
      <span className="flex h-5 shrink-0 items-center">
        <span
          aria-hidden="true"
          className={cn(
            RADIO_DOT,
            "group-data-[state=checked]:border-fg group-disabled:border-fg-disabled"
          )}
        >
          <span className="bg-fg group-disabled:bg-fg-disabled hidden size-2 rounded-full group-data-[state=checked]:block" />
        </span>
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-body flex flex-wrap items-center gap-x-2 gap-y-1 font-medium">
          {title}
          {tag}
        </span>
        {description && (
          <span className="text-caption text-fg-3 group-disabled:text-fg-disabled">
            {description}
          </span>
        )}
      </span>
    </RadioGroupPrimitive.Item>
  );
  if (!disabledReason) return item;
  // On a wrapper: as the trigger, the card would take the tooltip's
  // `data-state` in place of its own.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex min-w-0">{item}</span>
      </TooltipTrigger>
      <TooltipContent>{disabledReason}</TooltipContent>
    </Tooltip>
  );
}
