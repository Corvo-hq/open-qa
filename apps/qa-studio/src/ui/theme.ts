import { cookieValue } from "./cookies";

export const THEME_COOKIE = "cv-theme";

export const THEME_PREFS = ["dark", "light", "system"] as const;
export type ThemePref = (typeof THEME_PREFS)[number];
export type Theme = "dark" | "light";

/** A missing or unknown cookie means dark, the default. */
export function parseThemePref(value: string | null | undefined): ThemePref {
  return THEME_PREFS.find((pref) => pref === value) ?? "dark";
}

export function resolveTheme(pref: ThemePref, prefersLight: boolean): Theme {
  if (pref === "system") return prefersLight ? "light" : "dark";
  return pref;
}

/**
 * Each theme's `--canvas` in `styles/tokens.css`, for what
 * the browser paints around the page: the status bar and the address bar's
 * `theme-color`, and the manifest's colours.
 */
export const THEME_COLORS = {
  dark: "#0a0a0b",
  light: "#ffffff",
} as const satisfies Record<Theme, string>;

const PREFERS_LIGHT = "(prefers-color-scheme: light)";

export function themeCookie(pref: ThemePref): string {
  return `${THEME_COOKIE}=${pref}; Path=/; Max-Age=${60 * 60 * 24 * 365}; SameSite=Lax`;
}

/**
 * Saves the preference and repaints without a reload. The boot script's OS
 * listener reads the cookie again on every change, so "system" keeps
 * following the OS. This helper owns `data-theme`; consumers should not
 * overwrite it during rendering. Leave `color-scheme` to the consuming CSS.
 */
export function applyThemePref(
  pref: ThemePref,
  doc: {
    cookie: string;
    documentElement: { dataset: DOMStringMap };
  } = document,
  matchMedia: (query: string) => { matches: boolean } = (query) => window.matchMedia(query)
): void {
  doc.cookie = themeCookie(pref);
  doc.documentElement.dataset.theme = resolveTheme(pref, matchMedia(PREFERS_LIGHT).matches);
}

/**
 * Applies the saved preference again without saving it, for a page whose
 * document never ran the boot script or whose root element was reset.
 */
export function restoreThemePref(
  doc: {
    cookie: string;
    documentElement: { dataset: DOMStringMap };
  } = document,
  matchMedia: (query: string) => { matches: boolean } = (query) => window.matchMedia(query)
): void {
  doc.documentElement.dataset.theme = resolveTheme(
    parseThemePref(cookieValue(doc.cookie, THEME_COOKIE)),
    matchMedia(PREFERS_LIGHT).matches
  );
}

/**
 * Runs in <head> before the body paints, so the page never shows the wrong
 * theme. Reads the browser cookie using the same rules as `parseThemePref`
 * and `resolveTheme` (the test checks they agree). It also
 * follows the OS while the preference is "system".
 */
export const THEME_BOOT_SCRIPT = `(function(){try{var d=document.documentElement,m=window.matchMedia("${PREFERS_LIGHT}");function a(){var c=document.cookie.match(/(?:^|; )${THEME_COOKIE}=([^;]*)/),p=c?c[1]:"";d.dataset.theme=p==="light"||(p==="system"&&m.matches)?"light":"dark"}a();m.addEventListener("change",a)}catch(e){}})()`;
