"use client";

import { useEffect } from "react";

import { appViewportOf } from "../lib/phone";
import { useMediaQuery } from "../lib/use-media-query";

// Next keeps a workspace left behind mounted but hidden, and hiding it runs
// this effect's cleanup: the properties go only when no layout is left.
let mounted = 0;

/**
 * Keeps `--app-h` and `--app-top` on `<html>` as an on-screen keyboard opens
 * and closes (`appViewportOf`), so only on a touch screen. A page whose bottom
 * control must sit on the keyboard takes `h-[var(--app-h,100dvh)]`; anywhere
 * else the properties stay unset and the fallback holds.
 */
export function useAppHeight() {
  const touch = useMediaQuery("(pointer: coarse)");
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!touch || !viewport) return;
    const style = document.documentElement.style;
    mounted += 1;
    let frame = 0;
    // A root property that changes restyles the whole page: write only a
    // change, not every frame of a pinch or the keyboard sliding.
    const write = () => {
      frame = 0;
      const { height, top } = appViewportOf(viewport);
      if (style.getPropertyValue("--app-h") !== `${height}px`)
        style.setProperty("--app-h", `${height}px`);
      if (style.getPropertyValue("--app-top") !== `${top}px`)
        style.setProperty("--app-top", `${top}px`);
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(write);
    };
    write();
    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      mounted -= 1;
      if (mounted > 0) return;
      style.removeProperty("--app-h");
      style.removeProperty("--app-top");
    };
  }, [touch]);
}

/** Mounted once by the workspace layout. */
export function AppHeight() {
  useAppHeight();
  return null;
}
