import { Button } from "../components/button";
import { ACTION, STATES } from "../lib/copy";
import { cn } from "../utils";

/**
 * "<What isn't here>. <What makes it appear>." and at most one action
 * (DESIGN.md › Copy › Errors and empty states). Never shown for a failed or
 * paused load.
 */
export function EmptyState({
  title,
  hint,
  action,
  headingLevel,
  className,
}: Readonly<{
  title: React.ReactNode;
  hint?: React.ReactNode;
  action?: React.ReactNode;
  /** The title as a heading, when it is all a page has to say. */
  headingLevel?: 1 | 2 | 3 | 4 | 5;
  className?: string;
}>) {
  const Title = headingLevel ? (`h${headingLevel}` as const) : "p";
  return (
    <div className={cn("flex flex-col items-center gap-3 px-4 py-12 text-center", className)}>
      <Title className="text-body text-fg">{title}</Title>
      {hint && <p className="text-small text-fg-2">{hint}</p>}
      {action}
    </div>
  );
}

/**
 * Nothing matches what is chosen: "No investigations match Status: Running."
 * and a way back to everything.
 */
export function FilteredEmpty({
  object,
  filters,
  onClear,
  className,
}: Readonly<{
  object: string;
  /** Each as the UI names it: "Status: Running". */
  filters: readonly string[];
  onClear: () => void;
  className?: string;
}>) {
  return (
    <EmptyState
      className={className}
      title={STATES.filteredEmpty(object, filters)}
      action={
        <Button variant="ghost" onClick={onClear}>
          {ACTION.clearFilters}
        </Button>
      }
    />
  );
}
