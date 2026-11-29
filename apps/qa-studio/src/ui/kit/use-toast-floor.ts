"use client";

import { useEffect, useRef, type RefObject } from "react";

import { useIsPhone } from "./use-is-phone";
import { barFloorOf } from "../lib/phone";

const floors = new Map<HTMLElement, number>();

// On the toaster, not <html>: a bar moving with the page rewrites it each
// frame, and only the toasts read it.
function writeFloor() {
  const toaster = document.querySelector<HTMLElement>("[data-cv-toaster]");
  if (!toaster) return;
  const next = floors.size === 0 ? "" : `${Math.max(...floors.values())}px`;
  if (toaster.style.getPropertyValue("--toast-floor") === next) return;
  if (next) toaster.style.setProperty("--toast-floor", next);
  else toaster.style.removeProperty("--toast-floor");
}

/**
 * Returns the ref for a bar pinned to the bottom of a phone screen, safe area
 * included (the save bar, the composer, the tab bar): while it is mounted and
 * low on the screen (`barFloorOf`), toasts sit `gap` px above it, the highest
 * bar's when there are more. It writes `--toast-floor`, which `globals.css`
 * reads into `--toast-bottom`, and does nothing from 768 px.
 */
export function useToastFloor<T extends HTMLElement>(gap = 8): RefObject<T | null> {
  const ref = useRef<T>(null);
  const phone = useIsPhone();
  useEffect(() => {
    const bar = ref.current;
    if (!phone || !bar) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      // The rect is the layout viewport's, as clientHeight is; on iOS,
      // innerHeight shrinks with pinch zoom.
      const floor = barFloorOf(
        bar.getBoundingClientRect(),
        document.documentElement.clientHeight,
        gap
      );
      if (floor === null) floors.delete(bar);
      else floors.set(bar, floor);
      writeFloor();
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(measure);
    };
    // A sticky bar moves when the page scrolls past its place, in any
    // scroller, or when what sits above it changes height.
    const observer = new ResizeObserver(schedule);
    observer.observe(bar);
    observer.observe(document.body);
    const scroll = { capture: true, passive: true } as const;
    window.addEventListener("scroll", schedule, scroll);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("scroll", schedule, scroll);
      window.removeEventListener("resize", schedule);
      floors.delete(bar);
      writeFloor();
    };
  }, [phone, gap]);
  return ref;
}
