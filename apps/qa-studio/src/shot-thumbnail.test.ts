import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReplayAction } from "@corvo/qa-replay";
import { expect, it } from "vitest";
import { ShotThumbnail } from "./action-evidence";

it("takes the thumbnail and its warning from the same recorded action", () => {
  const base: ReplayAction = {
    seq: 1,
    start: 10,
    end: 10,
    view: "web",
    actor: "visitor",
    step: null,
    tool: "web_click",
    kind: "click",
    label: "Click",
    point: null,
    to: null,
    role: null,
    name: null,
    ok: true,
    before: true,
    after: true,
    changed: null,
    beforeShotMasked: false,
    shotMasked: true,
  };
  const actions = [
    base,
    { ...base, seq: 2, start: 20, end: 20, after: false, shotMasked: false },
    { ...base, seq: 3, start: 30, end: 30, beforeShotMasked: true, shotMasked: false },
    { ...base, seq: 4, start: 40, end: 40, shotMasked: undefined },
  ];
  for (const [t, seq, warn] of [
    [0, 0, false],
    [10, 1, false],
    [20, 1, false],
    [30, 3, true],
    [40, 4, true],
  ] as const) {
    const html = renderToStaticMarkup(
      createElement(ShotThumbnail, { base: "/evidence", actions, t, label: "Web" })
    );
    if (seq) expect(html).toContain(`seq=${seq}&amp;side=after`);
    else expect(html).toContain("No screenshot yet");
    expect(html.includes("Screenshot masking unverified")).toBe(warn);
  }
});
