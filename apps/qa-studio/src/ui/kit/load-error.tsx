"use client";

import { ChevronRight } from "lucide-react";

import { Button } from "../components/button";
import { ACTION, STATES } from "../lib/copy";
import { cn } from "../utils";

/**
 * "Couldn't load investigations." in place of what
 * didn't load (DESIGN.md › States), with one action and the raw error under
 * Details. Never a toast, never an empty state.
 */
export function LoadError({
  message,
  detail,
  action,
  onRetry,
  retryLabel = ACTION.retry,
  busyLabel = ACTION.retrying,
  retrying = false,
  className,
}: Readonly<{
  /** Consumer-owned failure copy, including product-specific reason handling. */
  message: string;
  /** Raw text for Details, e.g. "Request failed (502)". */
  detail?: string;
  /** Optional application action, such as signing in. */
  action?: React.ReactNode;
  onRetry?: () => void;
  /** "Check again" on a status. */
  retryLabel?: string;
  /** Shown while the retry is out: "Checking…" for "Check again". */
  busyLabel?: string;
  retrying?: boolean;
  className?: string;
}>) {
  return (
    <div
      role="alert"
      className={cn(
        "border-hairline-strong bg-surface-1 text-body text-fg flex flex-col items-start gap-2 rounded-lg border px-4 py-3",
        className
      )}
    >
      <p>{message}</p>
      {action ??
        (onRetry && (
          <Button variant="secondary" size="sm" needsNetwork onClick={onRetry}>
            {retrying ? busyLabel : retryLabel}
          </Button>
        ))}
      {detail && (
        <details className="group/details">
          <summary className="text-small text-fg-2 hover:text-fg inline-flex cursor-pointer list-none items-center gap-1 transition-colors [&::-webkit-details-marker]:hidden">
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 transition-transform duration-120 group-open/details:rotate-90"
            />
            {STATES.details}
          </summary>
          <p className="text-caption text-fg-2 pt-2 font-mono break-all">{detail}</p>
        </details>
      )}
    </div>
  );
}
