"use client";

import * as React from "react";
import { XIcon } from "lucide-react";
// The same package as ui/dialog.tsx: ResponsiveDialog puts this sheet's content
// under that dialog's root, so the two must share one Radix context.
import * as SheetPrimitive from "@radix-ui/react-dialog";

import { IconButton } from "./icon-button";
import { SHEET_DRAG, sheetClosesOnRelease, sheetDragOffset } from "../lib/sheet-drag";
import { cn } from "../utils";

function Sheet({ ...props }: React.ComponentProps<typeof SheetPrimitive.Root>) {
  return <SheetPrimitive.Root data-slot="sheet" {...props} />;
}

function SheetTrigger({ ...props }: React.ComponentProps<typeof SheetPrimitive.Trigger>) {
  return <SheetPrimitive.Trigger data-slot="sheet-trigger" {...props} />;
}

function SheetClose({ ...props }: React.ComponentProps<typeof SheetPrimitive.Close>) {
  return <SheetPrimitive.Close data-slot="sheet-close" {...props} />;
}

function SheetPortal({ ...props }: React.ComponentProps<typeof SheetPrimitive.Portal>) {
  return <SheetPrimitive.Portal data-slot="sheet-portal" {...props} />;
}

function SheetOverlay({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Overlay>) {
  return (
    <SheetPrimitive.Overlay
      data-slot="sheet-overlay"
      className={cn(
        "bg-scrim data-[state=closed]:animate-cv-fade-out data-[state=open]:animate-cv-fade-in fixed inset-0 z-50",
        className
      )}
      {...props}
    />
  );
}

// The drawer (left) and the bottom sheet slide in (DESIGN.md › Motion); the
// right sheet, which docks Details on tablets, only fades. Each keeps clear of
// a notch or home indicator on its side (DESIGN.md › Layout). The bottom
// sheet's lower edge is the top of an on-screen keyboard (--app-top and
// --app-h, useAppHeight), and it pads for the home indicator only by what the
// keyboard doesn't already cover; let go short of closing, it goes back with
// a transition.
const SIDE = {
  right:
    "inset-y-0 right-[env(safe-area-inset-right,0px)] h-full w-80 max-w-full rounded-l-xl data-[state=open]:animate-cv-fade-in",
  left: "bg-surface-1 inset-y-0 left-[env(safe-area-inset-left,0px)] h-full w-76 max-w-[85%] data-[state=open]:animate-cv-drawer-in",
  bottom:
    "inset-x-0 top-[calc(var(--app-top,0px)+var(--app-h,100dvh))] max-h-[calc(var(--app-h,100dvh)*0.85)] -translate-y-full rounded-t-xl pb-[max(0px,calc(env(safe-area-inset-bottom,0px)_-_(100dvh_-_var(--app-h,100dvh))))] transition-transform duration-200 ease-enter data-[dragging]:transition-none data-[state=open]:animate-cv-sheet-up [&_[data-sheet-drag]]:touch-none [&_[data-sheet-drag]]:select-none",
} as const;

// Where a drag starts: the grabber, the header, or a part marked
// `data-sheet-drag`, but not a control in it.
const DRAG_FROM = "[data-sheet-drag]";
const NOT_DRAG_FROM = "a, button, input, select, textarea, label";

type PointerHandlers = Pick<
  React.ComponentProps<typeof SheetPrimitive.Content>,
  "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel"
>;

/**
 * Drags the bottom sheet down from where it rests (`lib/sheet-drag.ts`); let
 * go far or fast enough, `close` closes it. Written straight onto the sheet,
 * so a drag doesn't re-render what it holds. `own` are the caller's handlers,
 * which run first.
 */
function useDragToClose(close: () => void, own: PointerHandlers): PointerHandlers {
  const drag = React.useRef<{
    pointerId: number;
    startY: number;
    lastY: number;
    lastAt: number;
    velocity: number;
  } | null>(null);
  const end = (sheet: HTMLElement) => {
    drag.current = null;
    delete sheet.dataset.dragging;
  };
  return {
    onPointerDown(event) {
      own.onPointerDown?.(event);
      const target = event.target as Element;
      // A sheet scrolled down would move instead of scrolling back up.
      if (
        event.button !== 0 ||
        !target.closest(DRAG_FROM) ||
        target.closest(NOT_DRAG_FROM) ||
        event.currentTarget.scrollTop > 0
      )
        return;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.dataset.dragging = "";
      drag.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        lastY: event.clientY,
        lastAt: event.timeStamp,
        velocity: 0,
      };
    },
    onPointerMove(event) {
      own.onPointerMove?.(event);
      const now = drag.current;
      if (!now || now.pointerId !== event.pointerId) return;
      const elapsed = event.timeStamp - now.lastAt;
      if (elapsed > 0) now.velocity = (event.clientY - now.lastY) / elapsed;
      now.lastY = event.clientY;
      now.lastAt = event.timeStamp;
      const offset = sheetDragOffset(now.startY, event.clientY);
      event.currentTarget.style.transform = offset ? `translateY(${offset}px)` : "";
    },
    onPointerUp(event) {
      own.onPointerUp?.(event);
      const now = drag.current;
      if (!now || now.pointerId !== event.pointerId) return;
      const sheet = event.currentTarget;
      // A finger that stopped before letting go didn't flick.
      const stopped = event.timeStamp - now.lastAt > SHEET_DRAG.flickWithin;
      const closes = sheetClosesOnRelease({
        offset: sheetDragOffset(now.startY, event.clientY),
        height: sheet.offsetHeight,
        velocity: stopped ? 0 : now.velocity,
      });
      end(sheet);
      if (!closes) {
        sheet.style.transform = "";
        return;
      }
      // Closing, it fades out where it was let go; a dialog that holds itself
      // open (a request out) gets it back in place.
      close();
      requestAnimationFrame(() => {
        if (sheet.dataset.state === "open") sheet.style.transform = "";
      });
    },
    onPointerCancel(event) {
      own.onPointerCancel?.(event);
      if (drag.current?.pointerId !== event.pointerId) return;
      end(event.currentTarget);
      event.currentTarget.style.transform = "";
    },
  };
}

// A sheet often holds nothing to type into, so Radix would focus the close
// button and pop its tooltip; the sheet itself takes focus instead.
function focusSheet(event: Event) {
  event.preventDefault();
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus();
}

/**
 * A drag closes the bottom sheet through its close button, so a sheet without
 * one doesn't drag; with one, closing never needs a drag.
 */
function SheetContent({
  className,
  children,
  side = "right",
  showCloseButton = true,
  onOpenAutoFocus = focusSheet,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Content> & {
  side?: keyof typeof SIDE;
  showCloseButton?: boolean;
}) {
  const closeRef = React.useRef<HTMLButtonElement>(null);
  const drag = useDragToClose(() => closeRef.current?.click(), props);
  const draggable = side === "bottom" && showCloseButton;
  return (
    <SheetPortal>
      <SheetOverlay />
      <SheetPrimitive.Content
        data-slot="sheet-content"
        onOpenAutoFocus={onOpenAutoFocus}
        className={cn(
          "bg-surface-2 text-fg data-[state=closed]:animate-cv-fade-out fixed z-50 flex flex-col shadow-[var(--shadow-dialog)] outline-none",
          SIDE[side],
          className
        )}
        {...props}
        {...(draggable && drag)}
      >
        {side === "bottom" && (
          <div aria-hidden="true" data-sheet-drag className="flex shrink-0 justify-center pt-2">
            <span className="bg-control-border h-1 w-8 rounded-full" />
          </div>
        )}
        {children}
        {showCloseButton && (
          <SheetPrimitive.Close asChild>
            <IconButton
              ref={closeRef}
              label="Close"
              className={cn("absolute right-1.5", side === "bottom" ? "top-5" : "top-3")}
              onTooltipEscape={() => closeRef.current?.click()}
            >
              <XIcon />
            </IconButton>
          </SheetPrimitive.Close>
        )}
      </SheetPrimitive.Content>
    </SheetPortal>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-header"
      data-sheet-drag
      className={cn(
        "border-hairline flex min-h-14 items-center gap-2 border-b pr-12 pl-4",
        className
      )}
      {...props}
    />
  );
}

function SheetBody({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-body"
      tabIndex={0}
      className={cn("flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto p-4", className)}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      {...props}
    />
  );
}

function SheetTitle({ className, ...props }: React.ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      data-slot="sheet-title"
      className={cn("text-title-s text-fg min-w-0 flex-1 truncate font-semibold", className)}
      {...props}
    />
  );
}

function SheetDescription({
  className,
  ...props
}: React.ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      data-slot="sheet-description"
      className={cn("text-small text-fg-2", className)}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetBody,
  SheetFooter,
  SheetTitle,
  SheetDescription,
};
