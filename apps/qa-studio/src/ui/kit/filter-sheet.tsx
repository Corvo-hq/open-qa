"use client";

import { useId, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";

import {
  ActionSheet,
  ActionSheetContent,
  ActionSheetGroup,
  ActionSheetGroupLabel,
  ActionSheetRadioGroup,
  ActionSheetRadioItem,
} from "./action-sheet";
import { Dot } from "./dot";
import { Button } from "../components/button";
import { IconButton } from "../components/icon-button";
import { ACTION } from "../lib/copy";
import { cn } from "../utils";

export type FilterSheetFilter<K extends string = string> = {
  key: K;
  /** "Service". */
  name: string;
  value: string | null;
  options: ReadonlyArray<{ value: string; label: string }>;
};

/**
 * A phone's Filter button beside a list's search, and the sheet it opens:
 * each filter the toolbar's `FilterChip`s set, its choices a group of rows, and
 * choosing the one already set clears it, as a chip's menu does. A choice
 * applies at once and the sheet stays open; `show` ("Show investigations")
 * closes it. The chips of the filters set stay under the search.
 */
export function FilterSheet<K extends string>({
  filters,
  onChange,
  onClear,
  show,
  className,
}: Readonly<{
  filters: ReadonlyArray<FilterSheetFilter<K>>;
  onChange: (key: K, value: string | null) => void;
  onClear: () => void;
  show: string;
  className?: string;
}>) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const showRef = useRef<HTMLButtonElement>(null);
  const set = filters.some((filter) => filter.value !== null);
  return (
    <>
      <IconButton
        ref={triggerRef}
        label="Filter"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className={cn("relative", className)}
      >
        <SlidersHorizontal />
        {set && <Dot tone="muted" size={6} className="ring-canvas absolute top-2 right-2 ring-2" />}
      </IconButton>
      <ActionSheet open={open} onOpenChange={setOpen}>
        <ActionSheetContent
          title="Filter"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus();
          }}
        >
          {/* A filter with nothing to choose yet (no service seen) has no group. */}
          {filters
            .filter((filter) => filter.options.length > 0)
            .map((filter) => (
              <FilterGroup
                key={filter.key}
                filter={filter}
                onChange={(value) => onChange(filter.key, value)}
              />
            ))}
          {/* Stays in reach however long the lists of choices grow. */}
          <div className="bg-surface-2 sticky -bottom-2 -mb-2 flex shrink-0 gap-2 px-1 pt-3 pb-3">
            <Button
              variant="ghost"
              className="flex-1"
              disabled={!set}
              onClick={() => {
                onClear();
                // This button is held once nothing is set; focus moves on.
                showRef.current?.focus();
              }}
            >
              {ACTION.clearFilters}
            </Button>
            <Button ref={showRef} className="flex-1" onClick={() => setOpen(false)}>
              {show}
            </Button>
          </div>
        </ActionSheetContent>
      </ActionSheet>
    </>
  );
}

function FilterGroup({
  filter,
  onChange,
}: Readonly<{
  filter: FilterSheetFilter;
  onChange: (value: string | null) => void;
}>) {
  const labelId = useId();
  return (
    <ActionSheetGroup labelledBy={labelId}>
      <ActionSheetGroupLabel id={labelId}>{filter.name}</ActionSheetGroupLabel>
      <ActionSheetRadioGroup value={filter.value ?? ""}>
        {filter.options.map((option) => (
          <ActionSheetRadioItem
            key={option.value}
            value={option.value}
            className="min-h-11"
            onSelect={(event) => {
              event.preventDefault();
              onChange(option.value === filter.value ? null : option.value);
            }}
          >
            <span className="min-w-0 truncate">{option.label}</span>
          </ActionSheetRadioItem>
        ))}
      </ActionSheetRadioGroup>
    </ActionSheetGroup>
  );
}
