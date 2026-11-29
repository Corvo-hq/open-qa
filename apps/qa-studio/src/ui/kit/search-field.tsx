"use client";

import { forwardRef, useId } from "react";
import { Search } from "lucide-react";

import { FIELD_HEIGHT } from "../components/input";
import { Kbd } from "../components/kbd";
import { cn } from "../utils";

/**
 * A search box, 32 tall (44 below 768) and 280 wide: the search icon, the
 * field and, while it is empty, the key that reaches it ("/"). Focus turns its
 * border --fg-3, like every field; the caller binds the key.
 */
export const SearchField = forwardRef<
  HTMLInputElement,
  Omit<React.InputHTMLAttributes<HTMLInputElement>, "type"> & {
    /** The field's accessible name: "Search investigations". */
    label: string;
    /** The key that focuses it, shown at its end. */
    shortcut?: string;
  }
>(({ label, shortcut, className, value, ...props }, ref) => {
  const id = useId();
  return (
    <div
      className={cn(
        "border-control-border bg-surface-2 focus-within:border-fg-3 flex w-70 max-w-full min-w-0 items-center gap-1.5 rounded-md border px-2.5",
        FIELD_HEIGHT,
        className
      )}
    >
      <Search aria-hidden="true" className="text-fg-3 size-4 shrink-0" />
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <input
        ref={ref}
        id={id}
        type="search"
        value={value}
        aria-keyshortcuts={shortcut}
        className="text-body max-md:text-title-s text-fg h-full min-w-0 flex-1 bg-transparent focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"
        {...props}
      />
      {/* A phone shows no keys. */}
      {shortcut && !value && <Kbd className="max-md:hidden">{shortcut}</Kbd>}
    </div>
  );
});
SearchField.displayName = "SearchField";
