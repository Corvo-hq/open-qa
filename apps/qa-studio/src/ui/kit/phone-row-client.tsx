"use client";

import { forwardRef, useEffect, useId, useRef, useState } from "react";
import { PHONE_ROW_ACTION_PX } from "../lib/phone-row-geometry";
import Link from "../link";
import type { LucideIcon } from "lucide-react";

import { useOnline } from "../runtime";
import { STATE } from "../lib/copy";
import { keepsKeys } from "../lib/keyboard";
import { cn } from "../utils";

/**
 * How long a row's actions ignore a tap after it opens: the time that opened
 * it sits where Clear lands, so a double tap would clear it.
 */
const OPEN_GUARD_MS = 400;

/** What a `PhoneRow` takes from `SwipeRow`: its row's handlers and the part that slides. */
export type RowGesture = {
  handlers: Pick<
    React.ComponentProps<"li">,
    | "onPointerDown"
    | "onPointerMove"
    | "onPointerUp"
    | "onPointerCancel"
    | "onClickCapture"
    | "onContextMenu"
  >;
  slideRef: React.RefObject<HTMLDivElement | null>;
};

/**
 * Which row of a phone list is open, one at a time, by key. Scrolling and
 * Escape close it wherever focus is, but in a dialog, sheet or menu, and so
 * does leaving: Next keeps a page mounted but hidden, and this lets go as it
 * hides.
 */
export function useOpenPhoneRow(): [string | null, (key: string | null) => void] {
  const [openRow, setOpenRow] = useState<string | null>(null);
  useEffect(() => {
    if (openRow === null) return;
    // A dialog, sheet or menu over the list keeps its own Escape and
    // scrolling, and focus goes back into the open row when it closes.
    const close = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape" || keepsKeys(target)) return;
      } else if (target?.closest?.('[role="dialog"], [role="alertdialog"], [role="menu"]')) {
        return;
      }
      setOpenRow(null);
    };
    document.addEventListener("scroll", close, {
      capture: true,
      passive: true,
    });
    // Before the dialog's own Escape takes it off the page.
    window.addEventListener("keydown", close, { capture: true });
    return () => {
      document.removeEventListener("scroll", close, { capture: true });
      window.removeEventListener("keydown", close, { capture: true });
    };
  }, [openRow]);
  useEffect(() => () => setOpenRow(null), []);
  return [openRow, setOpenRow];
}

/**
 * The `<ul>` of `PhoneRow`s, from edge to edge of the page's 16 px gutter.
 * Its last row has no hairline, unless the section `continues` in another
 * list right under it (pinned rows over the rest).
 */
export const PhoneList = forwardRef<
  HTMLUListElement,
  React.ComponentPropsWithoutRef<"ul"> & { continues?: boolean }
>(function PhoneList({ continues = false, className, ...props }, ref) {
  return (
    <ul
      ref={ref}
      className={cn("-mx-4", continues && "[&>li:last-child]:before:block", className)}
      {...props}
    />
  );
});

/**
 * A phone list row, at least 72 tall: an 18 px icon, the title over its
 * second line, and what sits top right (its `time`, or `trailing` such as a
 * chevron). The title's link covers the row, so a tap anywhere opens it;
 * there are no buttons in it but the time. A row with `actions` keeps them
 * behind it, and its time is the button that shows them (44 tall, at least
 * 52 wide, for a keyboard, Switch Control and VoiceOver): `open` slides the
 * row left by 72 px an action, and while it is open a tap on the row or
 * Escape only closes it. The list holds which row is open, one at a time
 * (`useOpenPhoneRow`). `leaving` collapses it to nothing in 200 ms. Render
 * inside a `PhoneList`; the hairline under each row starts at 48 px and the
 * last row has none.
 */
export function PhoneRow({
  icon,
  title,
  href,
  onSelect,
  titleHint,
  meta,
  time,
  trailing,
  footer,
  actions,
  open = false,
  onOpenChange,
  selected = false,
  leaving = false,
  gesture,
}: Readonly<{
  /** 18 px; only the icon carries a tone. */
  icon: React.ReactNode;
  title: string;
  /** Without one (or `onSelect`) the row is text: Incoming has no page of its own. */
  href?: string;
  /**
   * In place of `href`, for a row that opens a sheet rather than a page (a
   * memory fact): the title is the button that covers the row.
   */
  onSelect?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  titleHint?: string;
  /** The second line, cut to one line: `SpokenParts`, never a separator. */
  meta?: React.ReactNode;
  /**
   * The short age top right ("10h", `formatShortAgo`) at `at`; with
   * `actions`, `label` names its button: "10h, snooze, clear or more: Image resize…".
   */
  time?: { at: string; text: string; label: string };
  /** What sits top right when there is no time. */
  trailing?: React.ReactNode;
  /** Laid along the row's foot from 48 px, such as a `CountdownLine`. */
  footer?: React.ReactNode;
  /** `PhoneRowAction`s, 72 px each, left to right; each with its `key`. */
  actions?: readonly React.ReactNode[];
  open?: boolean;
  /** `false` means no row of the list is open, not only this one (`useOpenPhoneRow`). */
  onOpenChange?: (open: boolean) => void;
  /** Chosen with j and k. */
  selected?: boolean;
  /** Cleared or snoozed: it collapses, at once under reduced motion. */
  leaving?: boolean;
  /** A finger's swipe and long press: render a `SwipeRow` for them. */
  gesture?: RowGesture;
}>) {
  const titleClass = "text-phone-body text-fg line-clamp-2 font-medium wrap-anywhere";
  const actionsId = useId();
  const hasActions = Boolean(actions?.length);
  const openedAt = useRef(0);
  useEffect(() => {
    if (open) openedAt.current = performance.now();
  }, [open]);
  const corner = time ? (
    <PhoneRowTime
      time={time}
      open={open}
      controls={hasActions ? actionsId : undefined}
      onToggle={hasActions ? () => onOpenChange?.(!open) : undefined}
    />
  ) : (
    trailing
  );
  return (
    <li
      data-selected={selected || undefined}
      data-open={open || undefined}
      {...gesture?.handlers}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape") return;
        // Focus goes back to the time; the list's own Esc would let go of
        // the chosen row too.
        event.stopPropagation();
        onOpenChange?.(false);
        event.currentTarget.querySelector<HTMLElement>("[data-row-toggle]")?.focus();
      }}
      className={cn(
        "before:bg-hairline relative max-h-40 overflow-hidden transition-[max-height,opacity] duration-200 before:absolute before:right-0 before:bottom-0 before:left-12 before:z-10 before:h-px last:before:hidden motion-reduce:transition-none",
        "has-[[data-row-link]:focus-visible]:outline-focus has-[[data-row-link]:focus-visible]:outline-2 has-[[data-row-link]:focus-visible]:-outline-offset-2",
        leaving && "max-h-0 opacity-0",
        gesture && "touch-pan-y touch-pinch-zoom select-none [-webkit-touch-callout:none]"
      )}
    >
      <div
        ref={gesture?.slideRef}
        className={cn(
          // Over the actions, which come after it so Tab reaches them from the time.
          "bg-canvas relative z-1 grid min-h-18 items-start gap-x-3.5 px-4 py-3.5 transition-[translate,background-color] duration-200 in-data-dragging:transition-none motion-reduce:transition-none",
          corner ? "grid-cols-[18px_minmax(0,1fr)_auto]" : "grid-cols-[18px_minmax(0,1fr)]",
          (href || onSelect) && "hover:bg-surface-1 active:bg-surface-2",
          selected && "bg-surface-3 hover:bg-surface-3",
          open && "-translate-x-(--row-reveal)"
        )}
        style={
          hasActions
            ? ({
                "--row-reveal": `${actions!.length * PHONE_ROW_ACTION_PX}px`,
              } as React.CSSProperties)
            : undefined
        }
      >
        <span className="flex h-5 items-center">{icon}</span>
        <div className="flex min-w-0 flex-col gap-0.5">
          {href ? (
            <Link
              href={href}
              data-row-link
              title={titleHint}
              onClick={(event) => {
                if (!open) return;
                event.preventDefault();
                onOpenChange?.(false);
              }}
              className={cn(titleClass, "after:absolute after:inset-0 focus-visible:outline-none")}
            >
              {title}
            </Link>
          ) : onSelect ? (
            <button
              type="button"
              data-row-link
              aria-haspopup="dialog"
              title={titleHint}
              onClick={onSelect}
              className={cn(
                titleClass,
                "cursor-pointer text-left after:absolute after:inset-0 focus-visible:outline-none"
              )}
            >
              {title}
            </button>
          ) : (
            <p className={titleClass}>{title}</p>
          )}
          {meta && <p className="text-phone-meta text-fg-3 truncate">{meta}</p>}
        </div>
        {corner && <div className="flex">{corner}</div>}
        {footer && <span className="absolute right-0 bottom-0 left-12">{footer}</span>}
      </div>
      {hasActions && (
        <div
          id={actionsId}
          data-row-actions
          data-open={open || undefined}
          onClickCapture={(event) => {
            if (performance.now() - openedAt.current >= OPEN_GUARD_MS) return;
            event.preventDefault();
            event.stopPropagation();
          }}
          // Hidden, Tab passes them by until the row opens; they stay in
          // sight while the row slides back over them, and under a finger.
          className={cn(
            "absolute inset-y-0 right-0 flex transition-[visibility] duration-200 motion-reduce:transition-none",
            !open && "invisible in-data-dragging:visible"
          )}
        >
          {actions}
        </div>
      )}
    </li>
  );
}

/** A row's time in --fg-3: the button that shows its actions, or text for a viewer. */
function PhoneRowTime({
  time: { at, text: age, label },
  open,
  controls,
  onToggle,
}: Readonly<{
  time: NonNullable<React.ComponentProps<typeof PhoneRow>["time"]>;
  open: boolean;
  controls?: string;
  onToggle?: () => void;
}>) {
  const time = (
    <time dateTime={at} suppressHydrationWarning>
      {age}
    </time>
  );
  const text = "text-phone-meta text-fg-3 whitespace-nowrap tabular-nums";
  if (!onToggle) return <span className={text}>{time}</span>;
  return (
    <button
      type="button"
      data-row-toggle
      aria-label={label}
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      // Its 44 px reach past the row's padding, so the text sits on the title's line.
      className={cn(
        text,
        "hover:bg-surface-2 focus-visible:outline-focus relative z-10 -my-3.5 -mr-4 flex h-11 min-w-13 cursor-pointer items-start justify-end rounded-md pt-3.5 pr-4 pl-2 focus-visible:outline-2 focus-visible:-outline-offset-2"
      )}
    >
      {time}
    </button>
  );
}

/**
 * One of the actions behind a phone row, 72 wide and as tall as the row: a
 * 20 px icon over its word. `accent` is the one that settles it (Clear),
 * `quiet` the More that opens the rest in a sheet (`opensSheet`).
 */
export function PhoneRowAction({
  icon: Icon,
  label,
  name,
  tone = "neutral",
  needsNetwork = false,
  opensSheet = false,
  expanded = false,
  onClick,
}: Readonly<{
  icon: LucideIcon;
  /** The word under the icon: "Snooze". */
  label: string;
  /** What a screen reader hears: "Snooze for 1 hour: Image resize times out…". */
  name: string;
  tone?: "neutral" | "accent" | "quiet";
  /** Held offline, as `Button`'s: it stays focusable, says "You're offline" and does nothing. */
  needsNetwork?: boolean;
  /** Says it opens a sheet, and whether it is open, as a menu's trigger does. */
  opensSheet?: boolean;
  expanded?: boolean;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
}>) {
  const online = useOnline();
  const disabled = needsNetwork && !online;
  return (
    <button
      type="button"
      aria-label={disabled ? `${name}. ${STATE.offline}` : name}
      aria-haspopup={opensSheet ? "dialog" : undefined}
      aria-expanded={opensSheet ? expanded : undefined}
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
      className={cn(
        "text-caption focus-visible:outline-focus flex w-18 cursor-pointer flex-col items-center justify-center gap-1 font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 aria-disabled:cursor-not-allowed",
        tone === "accent"
          ? "bg-primary text-primary-foreground aria-disabled:bg-surface-3 aria-disabled:text-fg-disabled"
          : tone === "quiet"
            ? "bg-surface-2 text-fg aria-disabled:text-fg-disabled"
            : "bg-surface-3 text-fg aria-disabled:text-fg-disabled"
      )}
    >
      <Icon aria-hidden="true" className="size-5" />
      {label}
    </button>
  );
}
