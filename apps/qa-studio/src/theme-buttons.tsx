"use client";
import { useSyncExternalStore } from "react";
import { IconButton } from "@/ui/components/icon-button";
import { Sun, Moon } from "lucide-react";
import { applyThemePref } from "@/ui/theme";

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}
const snapshot = () => document.documentElement.dataset.theme === "light";
export function ThemeToggle() {
  const light = useSyncExternalStore(subscribe, snapshot, () => false);
  const label = light ? "Switch to dark theme" : "Switch to light theme";
  return (
    <IconButton label={label} onClick={() => applyThemePref(light ? "dark" : "light")}>
      {light ? <Moon /> : <Sun />}
    </IconButton>
  );
}
