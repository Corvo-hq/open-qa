"use client";
import { useSyncExternalStore } from "react";
import { Button } from "@/ui/components/button";
import { applyThemePref, parseThemePref, THEME_COOKIE, THEME_PREFS } from "@/ui/theme";
import { cookieValue } from "@/ui/cookies";

function subscribe(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}
const snapshot = () => parseThemePref(cookieValue(document.cookie, THEME_COOKIE));
const serverSnapshot = () => "dark" as const;

export function ThemeButtons() {
  const selected = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  return (
    <div role="group" aria-label="Appearance" className="flex flex-wrap gap-2">
      {THEME_PREFS.map((theme) => (
        <Button
          key={theme}
          variant="secondary"
          aria-pressed={selected === theme}
          className="aria-pressed:border-fg-3 aria-pressed:bg-surface-3"
          onClick={() => applyThemePref(theme)}
        >
          {theme === "dark" ? "Dark" : theme === "light" ? "Light" : "System"}
        </Button>
      ))}
    </div>
  );
}
