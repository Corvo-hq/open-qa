import { CircleX } from "lucide-react";

import { cn } from "../utils";

/**
 * "Couldn't <verb> <object>. <Reason>." beside what failed, never a toast
 * (DESIGN.md › Copy › Errors and empty states). `field` sits under a control,
 * in --danger, and the control points at it with `aria-describedby`; `action`
 * sits beside a button that failed: a danger icon and --fg text, announced when
 * it appears.
 */
export function InlineError({
  variant = "field",
  id,
  className,
  children,
}: Readonly<{
  variant?: "field" | "action";
  id?: string;
  className?: string;
  children: React.ReactNode;
}>) {
  if (variant === "field") {
    return (
      <p id={id} className={cn("text-small text-danger", className)}>
        {children}
      </p>
    );
  }
  return (
    <p
      id={id}
      role="alert"
      className={cn("text-small text-fg flex items-start gap-1.5", className)}
    >
      <CircleX aria-hidden="true" className="text-danger mt-0.75 size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  );
}
