"use client";

import * as React from "react";

import { Button, type ButtonProps } from "./button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";
import { cn } from "../utils";

export type IconButtonProps = Omit<
  ButtonProps,
  "aria-label" | "size" | "variant" | "disabledReason"
> & {
  /** The accessible name, and the tooltip unless `tooltip` says more. */
  label: string;
  tooltip?: React.ReactNode;
  variant?: "ghost" | "secondary" | "primary";
  size?: "md" | "sm";
  side?: React.ComponentProps<typeof TooltipContent>["side"];
  /**
   * Escape while the tooltip shows. Radix gives Escape to the topmost layer,
   * the tooltip, so a dialog's Close passes it on to close the dialog too.
   */
  onTooltipEscape?: () => void;
  /**
   * Holds the tooltip open, for a confirmation it shows after a click
   * ("Copied"); a click closes it otherwise.
   */
  tooltipOpen?: boolean;
  onTooltipOpenChange?: (open: boolean) => void;
};

export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  (
    {
      label,
      tooltip,
      variant = "ghost",
      size = "md",
      side,
      onTooltipEscape,
      tooltipOpen,
      onTooltipOpenChange,
      className,
      children,
      ...props
    },
    ref
  ) => (
    <Tooltip open={tooltipOpen} onOpenChange={onTooltipOpenChange}>
      <TooltipTrigger asChild>
        <Button
          ref={ref}
          variant={variant}
          size={size === "sm" ? "icon-sm" : "icon"}
          aria-label={label}
          className={cn(
            "[&_svg:not([class*='size-'])]:size-4",
            variant === "ghost" && "hover:text-fg",
            "aria-pressed:bg-surface-3 aria-pressed:text-fg aria-pressed:shadow-[inset_0_0_0_1px_var(--fg-3)]",
            className
          )}
          {...props}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side={side} onEscapeKeyDown={onTooltipEscape}>
        {tooltip ?? label}
      </TooltipContent>
    </Tooltip>
  )
);
IconButton.displayName = "IconButton";
