"use client";

import Link from "../link";
import { ChevronLeft } from "lucide-react";

/**
 * The page header: the title and one status line of values. No eyebrow
 * and no description (DESIGN.md › Copy › Headers). On a phone a tab's own
 * page shows the title large; under a back bar, which names the page and
 * goes back, the title is left to screen readers and `back` goes.
 */
export function PageHeader({
  title,
  status,
  actions,
  back,
}: Readonly<{
  title: React.ReactNode;
  status?: React.ReactNode;
  actions?: React.ReactNode;
  /** Detail pages: "‹ Connectors". */
  back?: { href: string; label: string };
}>) {
  return (
    <header className="flex min-h-23 flex-wrap items-end justify-between gap-x-4 gap-y-3 pt-6 pb-4 max-md:min-h-0 max-md:pt-1 max-md:in-data-[phone-bar=back]:pt-4">
      <div className="flex min-w-0 flex-col gap-1">
        {back && (
          <Link
            href={back.href}
            className="text-small text-fg-2 hover:text-fg -ml-1 inline-flex min-h-8 items-center gap-1 self-start transition-colors max-md:hidden"
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
            {back.label}
          </Link>
        )}
        <h1 className="text-title text-fg max-md:in-data-[phone-bar=tabs]:text-large-title font-semibold max-md:in-data-[phone-bar=back]:sr-only max-md:in-data-[phone-bar=tabs]:font-bold max-md:in-data-[phone-bar=tabs]:tracking-[-0.01em]">
          {title}
        </h1>
        {status && <div className="text-small text-fg-2 tabular-nums">{status}</div>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
