"use client";

import { Toaster as Sonner } from "sonner";

import { TOAST_CLASS, TOAST_ACTION_CLASS } from "../lib/toast-styles";
import { cn } from "../utils";

// Below 600 px sonner stretches its list to the window from the left offset
// and sizes each toast off that, which pushed ours off centre and against the
// right edge. Its CSS is unlayered, so only !important beats it: the list
// keeps between its offsets, and a toast stays its own width centred in it.
const NARROW_LIST = "max-[600px]:!w-auto";
const NARROW_TOAST = "max-[600px]:!w-fit max-[600px]:!max-w-full";

// Unstyled, so the toast is drawn from the theme tokens and follows the theme
// without reading it. Bottom centre, 5 s (DESIGN.md › Components), as high as
// `--toast-bottom` in globals.css says: sonner's 24 px on a desktop, above
// the home indicator or a page's bottom bar on a phone (`useToastFloor`).
// Only the icon of a typed toast carries a tone (G1). Mounted once in the
// root layout, so a toast outlives a workspace switch; globals.css hides it
// while a public page shows its own v1 toaster.
export function Toaster() {
  return (
    <div data-cv-toaster className="contents">
      <Sonner
        position="bottom-center"
        duration={5000}
        gap={8}
        className={NARROW_LIST}
        offset={{ bottom: "var(--toast-bottom)" }}
        // Below 600 px sonner spans the width between these; a phone has no rail.
        mobileOffset={{ left: 16, right: 16, bottom: "var(--toast-bottom)" }}
        toastOptions={{
          unstyled: true,
          classNames: {
            // Sonner positions each toast absolutely; centre it in the stack.
            toast: cn(TOAST_CLASS, NARROW_TOAST, "inset-x-0 mx-auto"),
            content: "flex min-w-0 flex-col gap-0.5 py-1",
            title: "font-normal",
            description: "text-fg-2",
            icon: "flex size-4 shrink-0 items-center [&>svg]:size-4",
            actionButton: TOAST_ACTION_CLASS,
            cancelButton: cn(TOAST_ACTION_CLASS, "text-fg-2 hover:text-fg"),
            success: "[&_[data-icon]]:text-fg-3",
            info: "[&_[data-icon]]:text-info",
            warning: "[&_[data-icon]]:text-warning",
            error: "[&_[data-icon]]:text-danger",
          },
        }}
      />
    </div>
  );
}
