import { expect, it } from "vitest";

import {
  applyThemePref,
  parseThemePref,
  resolveTheme,
  restoreThemePref,
  THEME_BOOT_SCRIPT,
  THEME_COOKIE,
  themeCookie,
} from "./theme";

function bootPage(cookie: string, prefersLight: boolean) {
  const media = {
    matches: prefersLight,
    listeners: [] as Array<() => void>,
    addEventListener(_type: string, listener: () => void) {
      this.listeners.push(listener);
    },
  };
  const document = {
    cookie,
    documentElement: { dataset: {} as Record<string, string> },
  };
  const window = { matchMedia: () => media };
  new Function("document", "window", THEME_BOOT_SCRIPT)(document, window);
  return { document, media };
}

const osTurnsLight = (media: ReturnType<typeof bootPage>["media"]) => {
  media.matches = true;
  media.listeners.forEach((listener) => listener());
};

it("has the boot script set the same theme as parseThemePref and resolveTheme, wherever the cookie sits", () => {
  // The cookie's raw value as parseThemePref would get it: undefined when the script must not find it.
  const rows: Array<[string, string | undefined]> = [
    ["other=1", undefined],
    ...["dark", "light", "system", "sepia"].map((value): [string, string] => [
      `other=1; ${THEME_COOKIE}=${value}; last=2`,
      value,
    ]),
    [`${THEME_COOKIE}=light`, "light"],
    [`x${THEME_COOKIE}=light`, undefined],
  ];
  for (const [cookie, value] of rows) {
    for (const prefersLight of [true, false]) {
      const { document } = bootPage(cookie, prefersLight);
      expect(
        document.documentElement.dataset.theme,
        `${cookie}, prefers light: ${prefersLight}`
      ).toBe(resolveTheme(parseThemePref(value), prefersLight));
    }
  }
});

it("keeps the preference for a year on every path", () => {
  expect(themeCookie("light")).toBe(
    `${THEME_COOKIE}=light; Path=/; Max-Age=31536000; SameSite=Lax`
  );
});

it("writes the cookie and repaints at once, resolving system against the OS", () => {
  const light = bootPage(`${THEME_COOKIE}=dark`, true);
  applyThemePref("light", light.document, () => light.media);
  expect(light.document.cookie).toBe(themeCookie("light"));
  expect(light.document.documentElement.dataset.theme).toBe("light");

  const system = bootPage("", true);
  applyThemePref("system", system.document, () => system.media);
  expect(system.document.documentElement.dataset.theme).toBe("light");
});

it("leaves the boot script following the OS after switching to system", () => {
  const { document, media } = bootPage(`${THEME_COOKIE}=dark`, false);
  applyThemePref("system", document, () => media);
  // A browser keeps only the name=value part of a written cookie.
  document.cookie = `${THEME_COOKIE}=system`;
  osTurnsLight(media);
  expect(document.documentElement.dataset.theme).toBe("light");
});

it("restores the theme as the boot script would, without writing the cookie", () => {
  const page = (cookie: string) => ({
    cookie,
    documentElement: { dataset: { theme: "dark" } as Record<string, string> },
  });
  for (const cookie of [
    "",
    `${THEME_COOKIE}=dark`,
    `${THEME_COOKIE}=light`,
    `${THEME_COOKIE}=system`,
    `${THEME_COOKIE}=bogus`,
  ]) {
    for (const prefersLight of [false, true]) {
      const doc = page(cookie);
      restoreThemePref(doc, () => ({ matches: prefersLight }));
      expect(doc.documentElement.dataset.theme, `${cookie}, prefers light: ${prefersLight}`).toBe(
        bootPage(cookie, prefersLight).document.documentElement.dataset.theme
      );
    }
  }
  const doc = page(`a=1; ${THEME_COOKIE}=light`);
  restoreThemePref(doc, () => ({ matches: false }));
  expect(doc.cookie).toBe(`a=1; ${THEME_COOKIE}=light`);
  expect(doc.documentElement.dataset.theme).toBe("light");
});
