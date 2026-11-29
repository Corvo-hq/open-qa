import { cn } from "../utils";

export const TAG_CLASS =
  "bg-surface-3 text-fg-2 text-caption inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 font-medium whitespace-nowrap [&>svg]:size-3 [&>svg]:shrink-0";

/** A neutral label such as "Default" or "Admins only". */
export function Tag({ className, ...props }: React.ComponentProps<"span">) {
  return <span className={cn(TAG_CLASS, className)} {...props} />;
}

const COUNT_TONE = {
  neutral: "bg-surface-3 text-fg-2",
  // The sidebar and rail Inbox count only: the one coloured fill besides the
  // focus ring and the primary and solid danger buttons (G1, DESIGN.md ›
  // Principles).
  warning: "bg-warning-soft text-warning",
} as const;

/** A number in a round chip: a tab's or a nav item's count. */
export function Count({
  tone = "neutral",
  className,
  ...props
}: React.ComponentProps<"span"> & { tone?: keyof typeof COUNT_TONE }) {
  return (
    <span
      className={cn(
        "text-caption inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 font-medium tabular-nums",
        COUNT_TONE[tone],
        className
      )}
      {...props}
    />
  );
}
