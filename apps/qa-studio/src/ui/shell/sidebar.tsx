import type { ReactNode } from "react";
import { cn } from "../utils";

export function Sidebar({
  label,
  switcher,
  toggle,
  status,
  search,
  navigation,
  account,
  className,
}: {
  label: string;
  switcher: ReactNode;
  toggle?: ReactNode;
  status?: ReactNode;
  search?: ReactNode;
  navigation: ReactNode;
  account?: ReactNode;
  className?: string;
}) {
  return (
    <nav
      aria-label={label}
      className={cn(
        "bg-surface-1 border-hairline flex h-full flex-col border-r px-3 pt-2 pb-3",
        className
      )}
    >
      <div className="flex shrink-0 flex-col pb-1">
        <div className="flex items-center gap-1">
          {switcher}
          {toggle}
        </div>
        {status}
        {search}
      </div>
      {navigation}
      <div className="shrink-0 pt-2">{account}</div>
    </nav>
  );
}
