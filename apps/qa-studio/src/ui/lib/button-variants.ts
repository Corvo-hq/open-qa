import { cva } from "class-variance-authority";

// Below 768 every size is at least 44 px tall (DESIGN.md › Layout).
// Disabled is styled for both `disabled` and `aria-disabled`: the kit keeps a
// disabled control focusable so its tooltip can say why. The disabled
// variants come after hover in the generated CSS, so they win. An icon
// beside a label is 16, as in IconButton and menu items, unless it sets a size.
const SECONDARY =
  "border-control-border bg-surface-2 text-fg hover:bg-surface-3 disabled:border-hairline-strong disabled:bg-transparent aria-disabled:border-hairline-strong aria-disabled:bg-transparent";

export const buttonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent font-sans font-medium whitespace-nowrap transition-colors select-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 disabled:cursor-not-allowed disabled:text-fg-disabled aria-disabled:cursor-not-allowed aria-disabled:text-fg-disabled",
  {
    variants: {
      variant: {
        primary:
          "bg-primary text-primary-foreground hover:bg-[color-mix(in_srgb,var(--accent)_88%,var(--canvas))] disabled:bg-surface-3 aria-disabled:bg-surface-3",
        secondary: SECONDARY,
        ghost: "text-fg-2 hover:bg-surface-2 disabled:bg-transparent aria-disabled:bg-transparent",
        danger:
          "bg-danger text-primary-foreground hover:bg-[color-mix(in_srgb,var(--danger)_88%,var(--canvas))] disabled:bg-surface-3 aria-disabled:bg-surface-3",
        "danger-quiet":
          "border-hairline-strong text-danger hover:bg-surface-2 disabled:bg-transparent aria-disabled:bg-transparent",
        // Registry components (ai-elements) ask for shadcn's name.
        outline: SECONDARY,
      },
      size: {
        sm: "h-7 px-3 text-caption max-md:min-h-11",
        md: "h-8 px-3 text-small max-md:min-h-11",
        lg: "h-10 px-3 text-small max-md:min-h-11",
        icon: "size-8 p-0 max-md:size-11",
        // Registry components (ai-elements, shadcn) reach for this name.
        "icon-sm": "size-7 p-0 max-md:size-11",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  }
);
