"use client";

import * as React from "react";
import { CheckIcon } from "lucide-react";
import { Slot } from "radix-ui";

import { Sheet, SheetContent, SheetHeader, SheetTitle } from "../components/sheet";
import { actionSheetStep, HELD_SHEET } from "../lib/action-sheet";
import { cn } from "../utils";

const CloseSheet = React.createContext<() => void>(() => {});
const RadioGroupValue = React.createContext<{
  value?: string;
  onValueChange?: (value: string) => void;
}>({});

/**
 * A menu as a bottom sheet (DESIGN.md › Layout): the phone's ⋯ and account
 * menus through `ResponsiveMenu`, or on its own for what only a phone opens.
 * Choosing an item closes it unless its `onSelect` calls `preventDefault()`,
 * as in `DropdownMenu`.
 */
function ActionSheet({
  open,
  onOpenChange,
  children,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}>) {
  const close = React.useCallback(() => onOpenChange(false), [onOpenChange]);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <CloseSheet value={close}>{children}</CloseSheet>
    </Sheet>
  );
}

// What a row hands its `onSelect`, sent from the row as DropdownMenu does.
const SELECT = "action-sheet.select";

const MOVE_KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);

function moveFocus(event: React.KeyboardEvent<HTMLDivElement>) {
  if (!MOVE_KEYS.has(event.key)) return;
  const rows = [
    ...event.currentTarget.querySelectorAll<HTMLElement>("[data-slot=action-sheet-item]"),
  ];
  const next = actionSheetStep(
    event.key,
    rows.indexOf(document.activeElement as HTMLElement),
    rows.map((row) => row.getAttribute("aria-disabled") === "true")
  );
  if (next === null) return;
  event.preventDefault();
  rows[next]?.focus();
}

/**
 * The sheet's rows, which scroll on their own; mounted as the sheet opens,
 * which is when `holdTaps` (`HELD_SHEET`) counts from. Past its time any
 * click goes, as an assistive technology's may come without a pointerdown; a
 * key's (detail 0) always does.
 */
function ActionSheetRows({
  holdTaps,
  children,
}: Readonly<{ holdTaps: boolean; children: React.ReactNode }>) {
  const openedAt = React.useRef(0);
  const touched = React.useRef(false);
  React.useEffect(() => {
    openedAt.current = performance.now();
  }, []);
  return (
    <div
      onPointerDownCapture={() => {
        touched.current = true;
      }}
      onClickCapture={(event) => {
        if (!holdTaps || event.detail === 0) return;
        const since = performance.now() - openedAt.current;
        if (since >= HELD_SHEET.releaseMs || (touched.current && since >= HELD_SHEET.anyMs)) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      className="flex min-h-0 flex-col overflow-y-auto p-2 [&_[data-slot=dropdown-menu-shortcut]]:hidden [&_[data-slot=kbd]]:hidden"
    >
      {children}
    </div>
  );
}

/**
 * The sheet: the grabber, `title` beside the close button, then the items,
 * which scroll on their own. The keys a desktop menu shows are left out.
 * `holdTaps` is for a sheet a long press opens (`SwipeRow`): letting go
 * of the row chooses nothing in it.
 */
function ActionSheetContent({
  title,
  holdTaps = false,
  onCloseAutoFocus,
  children,
}: Readonly<{
  title: string;
  holdTaps?: boolean;
  onCloseAutoFocus?: (event: Event) => void;
  children: React.ReactNode;
}>) {
  return (
    <SheetContent
      side="bottom"
      aria-describedby={undefined}
      onCloseAutoFocus={onCloseAutoFocus}
      onKeyDown={moveFocus}
    >
      {/* The title lines up with the rows' text. */}
      <SheetHeader className="pl-5">
        <SheetTitle>{title}</SheetTitle>
      </SheetHeader>
      <ActionSheetRows holdTaps={holdTaps}>{children}</ActionSheetRows>
    </SheetContent>
  );
}

type ActionSheetItemProps = Readonly<{
  /** Lends the row to its child, such as a link. */
  asChild?: boolean;
  variant?: "default" | "destructive";
  /** Lines up with the rows that start with an icon. */
  inset?: boolean;
  disabled?: boolean;
  /** Closes the sheet after, unless it calls `event.preventDefault()`. */
  onSelect?: (event: Event) => void;
  role?: "radio";
  "aria-checked"?: boolean;
  className?: string;
  ref?: React.Ref<HTMLButtonElement>;
  children?: React.ReactNode;
}>;

function ActionSheetItem({
  asChild,
  variant = "default",
  inset,
  disabled,
  onSelect,
  className,
  children,
  ...props
}: ActionSheetItemProps) {
  const close = React.use(CloseSheet);
  const Row = asChild ? Slot.Root : "button";
  return (
    <Row
      data-slot="action-sheet-item"
      data-variant={variant}
      type={asChild ? undefined : "button"}
      aria-disabled={disabled || undefined}
      className={cn(
        "text-phone-action text-fg hover:bg-surface-3 active:bg-surface-3 flex min-h-12 w-full shrink-0 cursor-pointer items-center gap-3 rounded-md px-3 text-left transition-colors select-none",
        "[&_svg:not([class*='text-'])]:text-fg-3 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-5",
        "aria-disabled:text-fg-disabled aria-disabled:cursor-not-allowed aria-disabled:hover:bg-transparent aria-disabled:active:bg-transparent",
        "data-[variant=destructive]:text-danger data-[variant=destructive]:*:[svg]:text-danger!",
        inset && "pl-11",
        className
      )}
      {...props}
      // A held row stays focusable, as a held button does, and does nothing:
      // stopped before a link it lends itself to sees the click.
      onClickCapture={
        disabled
          ? (event: React.MouseEvent) => {
              event.preventDefault();
              event.stopPropagation();
            }
          : undefined
      }
      onClick={(event: React.MouseEvent<HTMLElement>) => {
        const row = event.currentTarget;
        const select = new CustomEvent(SELECT, { cancelable: true });
        if (onSelect) row.addEventListener(SELECT, onSelect, { once: true });
        row.dispatchEvent(select);
        if (!select.defaultPrevented) close();
      }}
    >
      {children}
    </Row>
  );
}

/** Text that isn't a row: a group's name, or who the menu is about. */
function ActionSheetLabel({
  inset,
  className,
  ...props
}: React.ComponentProps<"div"> & { inset?: boolean }) {
  return (
    <div
      data-slot="action-sheet-label"
      className={cn(
        "text-phone-meta text-fg-3 shrink-0 px-3 pt-3 pb-1",
        inset && "pl-11",
        className
      )}
      {...props}
    />
  );
}

function ActionSheetSeparator({ className }: Readonly<{ className?: string }>) {
  return <div role="separator" className={cn("bg-hairline -mx-2 my-2 h-px shrink-0", className)} />;
}

/** Rows under a name, as a submenu shows on a phone. */
function ActionSheetGroup({
  labelledBy,
  children,
}: Readonly<{ labelledBy: string; children: React.ReactNode }>) {
  return (
    <div role="group" aria-labelledby={labelledBy} className="flex flex-col">
      {children}
    </div>
  );
}

/** A group's name, without the icon a submenu's trigger leads with. */
function ActionSheetGroupLabel({
  className,
  ...props
}: React.ComponentProps<typeof ActionSheetLabel>) {
  return <ActionSheetLabel className={cn("[&_svg]:hidden", className)} {...props} />;
}

function ActionSheetRadioGroup({
  value,
  onValueChange,
  children,
}: Readonly<{
  value?: string;
  onValueChange?: (value: string) => void;
  children?: React.ReactNode;
}>) {
  return (
    <RadioGroupValue value={{ value, onValueChange }}>
      <div role="radiogroup" className="flex flex-col">
        {children}
      </div>
    </RadioGroupValue>
  );
}

/** A choice: its check sits at the end, so an icon can lead the row. */
function ActionSheetRadioItem({
  value,
  onSelect,
  children,
  ...props
}: Omit<ActionSheetItemProps, "asChild" | "role" | "aria-checked"> & {
  value: string;
}) {
  const group = React.use(RadioGroupValue);
  const checked = group.value === value;
  return (
    <ActionSheetItem
      role="radio"
      aria-checked={checked}
      onSelect={(event) => {
        onSelect?.(event);
        group.onValueChange?.(value);
      }}
      {...props}
    >
      {children}
      {checked && <CheckIcon aria-hidden="true" className="text-fg ml-auto" />}
    </ActionSheetItem>
  );
}

export {
  ActionSheet,
  ActionSheetContent,
  ActionSheetItem,
  ActionSheetLabel,
  ActionSheetSeparator,
  ActionSheetGroup,
  ActionSheetGroupLabel,
  ActionSheetRadioGroup,
  ActionSheetRadioItem,
};
