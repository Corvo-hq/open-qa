"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { cn } from "../utils";

const SHOWN_MS = 2000;

/**
 * For a control that saves by itself (a switch, a select): call `flash()`
 * once the save succeeds and `SavedNote` says "Saved" for 2 s. Routine saves
 * get no toast (DESIGN.md › Copy › Voice).
 */
export function useSavedFlash(): [shown: boolean, flash: () => void] {
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const flash = useCallback(() => {
    clearTimeout(timer.current);
    setShown(true);
    timer.current = setTimeout(() => setShown(false), SHOWN_MS);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [shown, flash];
}

export function SavedNote({ shown, className }: Readonly<{ shown: boolean; className?: string }>) {
  return (
    <span role="status" className={cn("text-small text-fg-3", className)}>
      {shown ? "Saved" : null}
    </span>
  );
}
