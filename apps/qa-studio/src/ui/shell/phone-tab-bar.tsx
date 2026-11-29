"use client";
import type { LucideIcon } from "lucide-react";
import Link from "../link";
import { useToastFloor } from "../kit/use-toast-floor";
import { cn } from "../utils";
export type PhoneTab = {
  href: string;
  label: string;
  icon: LucideIcon;
  active?: boolean;
  mark?: React.ReactNode;
  detail?: string;
  onClick?: React.MouseEventHandler<HTMLAnchorElement>;
};
export function PhoneTabBar({
  label,
  items,
  className,
}: {
  label: string;
  items: readonly PhoneTab[];
  className?: string;
}) {
  const ref = useToastFloor<HTMLElement>(12);
  return (
    <nav
      ref={ref}
      aria-label={label}
      className={cn(
        "bg-surface-1 border-hairline fixed inset-x-0 bottom-0 z-30 border-t px-1 pb-[max(12px,env(safe-area-inset-bottom))]",
        className
      )}
    >
      <ul className="flex h-13">
        {items.map((tab) => {
          const { href, active } = tab;
          return (
            <li key={tab.href} className="min-w-0 flex-1">
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                onClick={tab.onClick}
                className={cn(
                  "text-micro text-fg-3 hover:text-fg-2 flex h-full flex-col items-center justify-center gap-0.5 font-medium transition-colors",
                  active && "text-fg hover:text-fg"
                )}
              >
                <span className="relative inline-flex">
                  <tab.icon aria-hidden="true" className="size-6" />
                  {tab.mark}
                </span>
                <span className="max-w-full truncate">{tab.label}</span>
                {tab.detail && <span className="sr-only">, {tab.detail}</span>}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
