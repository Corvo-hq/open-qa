"use client";
import { ChevronLeft } from "lucide-react";
import { IconButton } from "../components/icon-button";
import { cn } from "../utils";
export function PhoneBackBar({
  title,
  backLabel,
  onBack,
  className,
}: {
  title: string | null;
  backLabel: string;
  onBack: () => void;
  className?: string;
}) {
  return (
    <header
      className={cn(
        "bg-canvas border-hairline grid h-13 grid-cols-[44px_minmax(0,1fr)_44px] items-center border-b px-1",
        className
      )}
    >
      <IconButton label={backLabel} onClick={onBack}>
        <ChevronLeft />
      </IconButton>
      {title && (
        <p title={title} className="text-phone-body text-fg truncate text-center font-semibold">
          {title}
        </p>
      )}
    </header>
  );
}
