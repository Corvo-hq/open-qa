import { cn } from "../utils";

export function SectionHeader({
  title,
  meta,
  actions,
  id,
  as: Heading = "h2",
  className,
}: Readonly<{
  title: React.ReactNode;
  /** Values beside the title in --fg-3, such as a count. */
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  /** For the section's `aria-labelledby`. */
  id?: string;
  as?: "h2" | "h3";
  className?: string;
}>) {
  return (
    <div
      className={cn(
        "flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1",
        className
      )}
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <Heading id={id} className="text-body text-fg font-semibold">
          {title}
        </Heading>
        {meta && <div className="text-caption text-fg-3 tabular-nums">{meta}</div>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}
