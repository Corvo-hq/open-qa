import type { ReactNode } from "react";
import { cn } from "../utils";
export function PhoneTopBar({
  switcher,
  account,
  className,
}: {
  switcher: ReactNode;
  account?: ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        "bg-canvas flex h-13 items-center justify-between gap-2 pr-1.5 pl-1",
        className
      )}
    >
      {switcher}
      {account}
    </header>
  );
}
