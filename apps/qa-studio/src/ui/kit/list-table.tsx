import { ArrowDown, ArrowUp } from "lucide-react";

import { cn } from "../utils";

/**
 * A full-width list on the canvas, as the investigations list draws it: a
 * 48 px toolbar sticky at the top, a 36 px column header sticky under it,
 * then the rows. One control covers each row (`ROW_COVER`), so the whole
 * row opens it; what has a tooltip or a link of its own sits above that
 * control (`ROW_RAISED`) and under the sticky header and toolbar, so
 * scrolled rows pass beneath them.
 */

/** What sits above a row's covering control: under the column header (5) and the toolbar (10). */
export const ROW_RAISED = "relative z-[1]";

/**
 * The control that covers its row, marked `data-row-cover`: the row's link,
 * or its toggle. The row draws its focus ring.
 */
export const ROW_COVER = "after:absolute after:inset-0 focus-visible:outline-none";

/** The toolbar over a list: 48 tall, sticky at the top, a hairline under it. */
export function ListToolbar({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      {...props}
      className={cn(
        "border-hairline bg-canvas sticky top-[var(--phone-bar-h,0px)] z-10 flex min-h-12 flex-wrap items-stretch justify-between gap-x-4 gap-y-2 border-b",
        className
      )}
    />
  );
}

/**
 * A list's column header: 36 tall, sticky under the toolbar, whose height
 * the page keeps in `--cv-toolbar-h` (it wraps when narrow); 12/16 `--fg-3`
 * over a strong hairline. Its cells are `ColumnHeader`s on the rows' grid
 * (`className`).
 */
export function TableHeader({ className, ...props }: Omit<React.ComponentProps<"div">, "role">) {
  return (
    <div
      {...props}
      role="row"
      className={cn(
        "border-hairline-strong bg-canvas text-caption text-fg-3 sticky top-[calc(var(--phone-bar-h,0px)+var(--cv-toolbar-h))] z-[5] min-h-9 border-b font-medium",
        className
      )}
    />
  );
}

/** One column's name; the sorted column says which way (`aria-sort`) with an arrow after it. */
export function ColumnHeader({
  sort,
  className,
  children,
}: Readonly<{
  sort?: "ascending" | "descending";
  className?: string;
  children?: React.ReactNode;
}>) {
  const Arrow = sort === "ascending" ? ArrowUp : ArrowDown;
  return (
    <span
      role="columnheader"
      aria-sort={sort}
      className={cn(sort && "inline-flex items-center gap-1", className)}
    >
      {children}
      {sort ? <Arrow aria-hidden="true" className="size-3.5" /> : null}
    </span>
  );
}

const ROW_HEIGHT = {
  56: "min-h-14 py-2",
  48: "min-h-12 py-1",
  40: "min-h-10",
} as const;

/**
 * One row: 56 tall for two lines, 48 or 40 for one, on the header's grid
 * (`className`). `--surface-2` on hover; `selected` (j and k) is
 * `--surface-3` with `aria-selected`; `tinted` plays the 600 ms `cv-tint`
 * the reader comes back to. Its covering control's keyboard focus rings the
 * whole row.
 */
export function ListRow({
  height = 48,
  selected = false,
  tinted = false,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "role" | "aria-selected"> & {
  height?: keyof typeof ROW_HEIGHT;
  selected?: boolean;
  tinted?: boolean;
}) {
  return (
    <div
      {...props}
      role="row"
      aria-selected={selected}
      className={cn(
        "border-hairline hover:bg-surface-2 relative border-b transition-colors",
        ROW_HEIGHT[height],
        selected && "bg-surface-3 hover:bg-surface-3",
        tinted && "animate-cv-tint",
        "has-[[data-row-cover]:focus-visible]:outline-focus has-[[data-row-cover]:focus-visible]:outline-2 has-[[data-row-cover]:focus-visible]:-outline-offset-2",
        className
      )}
    />
  );
}
