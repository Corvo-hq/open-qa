import { expect, it } from "vitest";

import { cn } from "./utils";

it("merges classes, keeping a type step next to a colour and letting a later size, colour or motion win", () => {
  const rows: Array<[[string, string], string]> = [
    [["text-caption", "text-fg-3"], "text-caption text-fg-3"],
    [["text-title-s", "text-fg"], "text-title-s text-fg"],
    [["text-[13px]", "text-small"], "text-small"],
    [["text-body", "text-sm"], "text-sm"],
    [["text-fg-2", "text-fg-3"], "text-fg-3"],
    [["data-open:animate-cv-menu-in", "data-open:animate-none"], "data-open:animate-none"],
    [["ease-enter", "ease-exit"], "ease-exit"],
  ];
  for (const [classes, merged] of rows) expect(cn(...classes), classes.join(" + ")).toBe(merged);
});
