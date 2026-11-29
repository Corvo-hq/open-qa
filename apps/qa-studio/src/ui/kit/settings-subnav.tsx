import { cn } from "../utils";

import { NavItem } from "./nav-item";

export type SettingsSubnavItem = {
  href: string;
  label: string;
  active?: boolean;
  /** After the label: a count. */
  extra?: React.ReactNode;
};

/**
 * A section's own pages beside the form column (Agent, Settings): 220 wide,
 * 32 px items, no group labels. The current page has `NavItem`'s fill and
 * bar. Below 768 `SectionLayout` leaves it out: a phone reaches these pages
 * from the Settings list.
 */
export function SettingsSubnav({
  label,
  items,
  className,
}: Readonly<{
  /** The nav's accessible name: the section, "Settings". */
  label: string;
  items: ReadonlyArray<SettingsSubnavItem>;
  className?: string;
}>) {
  return (
    <nav aria-label={label} className={cn("md:w-55 md:shrink-0", className)}>
      <ul className="flex flex-wrap gap-1 md:flex-col md:gap-0.5">
        {items.map((item) => (
          <li key={item.href}>
            <NavItem href={item.href} label={item.label} active={item.active} className="h-8">
              {item.extra}
            </NavItem>
          </li>
        ))}
      </ul>
    </nav>
  );
}
