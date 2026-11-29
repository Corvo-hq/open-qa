"use client";

import { ChevronDown, X } from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../components/dropdown-menu";
import { cn } from "../utils";

const CHIP =
  "text-small inline-flex h-7 shrink-0 cursor-pointer items-center rounded-md font-medium whitespace-nowrap transition-colors";

/**
 * One filter of a toolbar, 28 tall. Unset it reads "Service" with a chevron,
 * in --fg-2 inside a control border; set it reads "Service: checkout-api" on
 * --surface-3 with an × that clears it. Either opens the menu of options,
 * where choosing the one already set clears it too.
 */
export function FilterChip({
  name,
  value,
  options,
  onChange,
  menuLabel,
  className,
}: Readonly<{
  /** "Service". */
  name: string;
  value: string | null;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string | null) => void;
  /** The menu's accessible name: "Filter by service". */
  menuLabel: string;
  className?: string;
}>) {
  const chosen = options.find((option) => option.value === value);
  const menu = (
    <DropdownMenuContent align="end" aria-label={menuLabel} className="max-h-100">
      <DropdownMenuRadioGroup value={value ?? ""}>
        {options.map((option) => (
          <DropdownMenuRadioItem
            key={option.value}
            value={option.value}
            indicator="end"
            onSelect={() => onChange(option.value === value ? null : option.value)}
          >
            <span className="min-w-0 truncate">{option.label}</span>
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  );

  if (!chosen) {
    return (
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          className={cn(
            CHIP,
            "border-control-border text-fg-2 hover:bg-surface-2 hover:text-fg gap-1 border pr-1.5 pl-2.5",
            className
          )}
        >
          {name}
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </DropdownMenuTrigger>
        {menu}
      </DropdownMenu>
    );
  }

  const label = `${name}: ${chosen.label}`;
  // A long value is cut, never the ×, and never wider than the toolbar.
  return (
    <span
      className={cn(
        "border-fg-3 bg-surface-3 text-fg inline-flex h-7 max-w-full min-w-0 items-center rounded-md border",
        className
      )}
    >
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          title={label}
          className={cn(CHIP, "hover:bg-surface-2 h-6.5 min-w-0 shrink px-2")}
        >
          <span className="truncate">{label}</span>
        </DropdownMenuTrigger>
        {menu}
      </DropdownMenu>
      <button
        type="button"
        aria-label={`Remove filter ${label}`}
        onClick={() => onChange(null)}
        className={cn(CHIP, "hover:bg-surface-2 h-6.5 px-1.5")}
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </span>
  );
}
