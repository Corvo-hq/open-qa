type TargetLike = {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selectors: string) => unknown;
};

/**
 * Whether a single-key shortcut should leave this key alone: the user is
 * typing, or a menu or dialog has the keyboard. `own` (a selector) is the
 * one dialog whose own key it is, the Details sheet for ".": inside it the
 * key still works, unless a field or a menu or dialog on it has it.
 */
export function keepsKeys(target: TargetLike | null, own?: string): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName ?? "")) {
    return true;
  }
  const layer = target.closest?.('[role="dialog"], [role="alertdialog"], [role="menu"]');
  if (!layer) return false;
  return own === undefined || layer !== target.closest?.(own);
}
