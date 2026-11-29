import type { ReactNode } from "react";
import { cn } from "../utils";

export function Rail({
  label,
  switcher,
  toggle,
  search,
  navigation,
  account,
  className,
}: {
  label: string;
  switcher: ReactNode;
  toggle?: ReactNode;
  search?: ReactNode;
  navigation: ReactNode;
  account?: ReactNode;
  className?: string;
}) {
  return (
    <nav
      aria-label={label}
      className={cn(
        "bg-surface-1 border-hairline flex h-full flex-col items-center gap-1 border-r py-3",
        className
      )}
    >
      {switcher}
      {toggle}
      {search}
      {navigation}
      {account}
    </nav>
  );
}
