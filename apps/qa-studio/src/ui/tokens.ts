/**
 * The custom `--text-*`, `--animate-*` and `--ease-*` names in
 * `styles/base.css`. tailwind-merge drops a class it doesn't know as a size
 * (`cn("text-caption", "text-fg-3")` would lose the size), so `cn` is built
 * from these lists. Consumer CSS registry tests keep these names in sync.
 */
export const TEXT_STEPS = [
  "micro",
  "caption",
  "small",
  "body",
  "prose",
  "title-s",
  "title",
  "display",
  "large-title",
  "phone-count",
  "phone-meta",
  "phone-body",
  "phone-action",
  "phone-prose",
] as const;

export const ANIMATIONS = [
  "cv-fade-in",
  "cv-fade-out",
  "cv-menu-in",
  "cv-pop-in",
  "cv-sheet-up",
  "cv-drawer-in",
  "cv-tint",
  "cv-drain",
] as const;

export const EASES = ["enter", "exit"] as const;
