"use client";

import * as React from "react";
import { FIELD_HEIGHT } from "../lib/field-height";
import { cn } from "../utils";

// 16/24 below 768 px: iOS zooms the page into a field under 16 px. A field
// shows focus with its border, never the ring (DESIGN.md › Focus).
const FIELD =
  "border-control-border bg-surface-2 text-fg text-body max-md:text-title-s w-full min-w-0 rounded-md border px-2.5 focus:border-fg-3 focus-visible:outline-none aria-invalid:border-danger read-only:border-hairline-strong read-only:bg-transparent read-only:text-fg-2 disabled:cursor-not-allowed disabled:border-hairline-strong disabled:bg-transparent disabled:text-fg-disabled";

export const Input = React.forwardRef<
  HTMLInputElement,
  Omit<React.InputHTMLAttributes<HTMLInputElement>, "prefix"> & {
    /**
     * Fixed text before the value, such as "example.test/". The box then shows
     * the input's focus with its border, and `className` styles the box.
     */
    prefix?: string;
  }
>(({ className, type = "text", prefix, ...props }, ref) => {
  if (prefix === undefined) {
    return (
      <input ref={ref} type={type} className={cn(FIELD, FIELD_HEIGHT, className)} {...props} />
    );
  }
  return (
    <div
      className={cn(
        "border-control-border bg-surface-2 text-fg text-body max-md:text-title-s flex w-full min-w-0 items-center rounded-md border px-2.5",
        FIELD_HEIGHT,
        "focus-within:border-fg-3",
        "has-[[aria-invalid=true]]:border-danger has-disabled:border-hairline-strong has-disabled:text-fg-disabled has-disabled:bg-transparent",
        className
      )}
    >
      <span className="text-fg-3 shrink-0 select-none">{prefix}</span>
      <input
        ref={ref}
        type={type}
        className="h-full min-w-0 flex-1 bg-transparent focus-visible:outline-none disabled:cursor-not-allowed"
        {...props}
      />
    </div>
  );
});
Input.displayName = "Input";

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => {
  return (
    <textarea ref={ref} className={cn(FIELD, "min-h-22 resize-y py-1.5", className)} {...props} />
  );
});
Textarea.displayName = "Textarea";
