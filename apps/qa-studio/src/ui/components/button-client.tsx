"use client";

import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import type { VariantProps } from "class-variance-authority";

import { buttonVariants } from "../lib/button-variants";
import { useOnline } from "../runtime";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
import { STATE } from "../lib/copy";
import { cn } from "../utils";

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /**
   * Disables the button and says why in a tooltip. The button stays
   * focusable, so keyboard users reach the reason too.
   */
  disabledReason?: string;
  /** Disabled while offline, with the tooltip "You're offline" (UX-14). */
  needsNetwork?: boolean;
}

const BaseButton = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild, disabledReason, onClick, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    const button = (
      <Comp
        ref={ref}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
        {...(disabledReason
          ? {
              "aria-disabled": true,
              onClick: (event: React.MouseEvent<HTMLButtonElement>) => event.preventDefault(),
            }
          : { onClick })}
      />
    );
    if (!disabledReason) return button;
    return (
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent>{disabledReason}</TooltipContent>
      </Tooltip>
    );
  }
);
BaseButton.displayName = "BaseButton";

// Only buttons that need the network subscribe to it.
const NetworkButton = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ disabledReason, ...props }, ref) => {
    const online = useOnline();
    return (
      <BaseButton ref={ref} {...props} disabledReason={online ? disabledReason : STATE.offline} />
    );
  }
);
NetworkButton.displayName = "NetworkButton";

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ needsNetwork, ...props }, ref) =>
    needsNetwork ? <NetworkButton ref={ref} {...props} /> : <BaseButton ref={ref} {...props} />
);
Button.displayName = "Button";
