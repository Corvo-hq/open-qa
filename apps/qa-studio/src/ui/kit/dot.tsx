import { cn } from "../utils";

const TONE = {
  info: "bg-info",
  warning: "bg-warning",
  danger: "bg-danger",
  muted: "bg-fg-3",
  // Green is the heartbeat's "receiving" dot and a run that ended well.
  success: "bg-success",
} as const;

export type DotTone = keyof typeof TONE;

/** A static dot, 8 px or 6 px. It never pulses (DESIGN.md › Motion). */
export function Dot({
  tone = "muted",
  size = 8,
  className,
}: Readonly<{ tone?: DotTone; size?: 8 | 6; className?: string }>) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block shrink-0 rounded-full",
        size === 8 ? "size-2" : "size-1.5",
        TONE[tone],
        className
      )}
    />
  );
}
