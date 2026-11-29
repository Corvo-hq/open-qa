/** The toast's look, shared with its specimen on the design page. */
export const TOAST_CLASS =
  "bg-surface-3 text-fg text-caption font-sans flex min-h-10 w-fit max-w-[calc(100vw-2rem)] items-center gap-3 rounded-lg py-1 pr-3 pl-3 shadow-[var(--shadow-pop)] has-[[data-button]]:pr-1";

// Undo stays 28 tall, so the toast stays 40, and reaches 44 to a thumb.
export const TOAST_ACTION_CLASS =
  "text-caption text-fg hover:bg-surface-2 h-7 shrink-0 cursor-pointer rounded-md px-3 font-medium transition-colors max-md:tap-target";
