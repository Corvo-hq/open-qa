"use client";

import * as React from "react";
import { Switch as SwitchPrimitive } from "radix-ui";

import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
import { cn } from "../utils";

// Disabled is styled for both `disabled` and `aria-disabled`: with a
// `disabledReason` the switch stays focusable so its tooltip can say why, as
// a Button does.
function Switch({
  className,
  size = "default",
  disabledReason,
  onClick,
  ...props
}: React.ComponentProps<typeof SwitchPrimitive.Root> & {
  size?: "sm" | "default";
  /**
   * Holds the switch where it is and says why in a tooltip ("Admins only").
   * It stays focusable, so keyboard users reach the reason too.
   */
  disabledReason?: string;
}) {
  const root = (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-size={size}
      className={cn(
        "peer group/switch max-md:tap-target inline-flex shrink-0 cursor-pointer items-center rounded-full transition-colors duration-120 disabled:cursor-not-allowed aria-disabled:cursor-not-allowed data-[size=default]:h-5 data-[size=default]:w-9 data-[size=sm]:h-4 data-[size=sm]:w-7",
        "bg-surface-3 enabled:not-aria-disabled:data-[state=checked]:bg-primary disabled:shadow-[inset_0_0_0_1px_var(--fg-disabled)] aria-disabled:shadow-[inset_0_0_0_1px_var(--fg-disabled)] enabled:not-aria-disabled:data-[state=unchecked]:shadow-[inset_0_0_0_1px_var(--control-border)]",
        className
      )}
      {...props}
      {...(disabledReason
        ? {
            "aria-disabled": true,
            onClick: (event: React.MouseEvent<HTMLButtonElement>) => event.preventDefault(),
          }
        : { onClick })}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "bg-fg-3 group-enabled/switch:group-not-aria-disabled/switch:data-[state=checked]:bg-canvas group-disabled/switch:bg-fg-disabled group-aria-disabled/switch:bg-fg-disabled ease-enter pointer-events-none block translate-x-[2px] rounded-full transition-transform duration-120 group-data-[size=default]/switch:size-4 group-data-[size=sm]/switch:size-3 group-data-[size=default]/switch:data-[state=checked]:translate-x-[18px] group-data-[size=sm]/switch:data-[state=checked]:translate-x-[14px]"
        )}
      />
    </SwitchPrimitive.Root>
  );
  if (!disabledReason) return root;
  // The tooltip hangs on a wrapper: as the trigger, the switch would take
  // the tooltip's `data-state` in place of its own.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">{root}</span>
      </TooltipTrigger>
      <TooltipContent>{disabledReason}</TooltipContent>
    </Tooltip>
  );
}

export { Switch };
