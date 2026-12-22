import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { afterEach, expect, it } from "vitest";
import { runTime } from "@corvo/qa-replay";
import { generateReport } from "./generate";
import { loadReport } from "./load";

type ClockCase = {
  id: string;
  state: string;
  basis: "run" | "recording";
  offset: number | null;
  duration: number;
  intervals: Record<string, [number, number | null]>;
  frames: Record<string, [number, number]>;
  screen: string | null;
};
// The table Studio is checked against.
// @ts-expect-error A plain script, which TypeScript does not read in this package.
const script = await import("../../../qa-studio/scripts/clock-cases.mjs");
const { CLOCK_CASES, clockCaseFixture } = script as {
  CLOCK_CASES: ClockCase[];
  clockCaseFixture: (root: string, given: ClockCase) => Promise<unknown>;
};

const roots: string[] = [];
afterEach(() =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
);
async function write(...cases: ClockCase[]) {
  const root = await mkdtemp(join(tmpdir(), "qa-clock-cases-"));
  roots.push(root);
  for (const given of cases) await clockCaseFixture(root, given);
  return root;
}

it.each(CLOCK_CASES)("shows every frame of every view where it belongs: $id", async (given) => {
  const { replay } = await loadReport(await write(given), given.id);
  expect(replay.clock.basis).toBe(given.basis);
  expect(replay.clock.basis === "run" ? replay.clock.offset : 0).toBe(given.offset);
  expect(replay.duration).toBe(given.duration);
  const intervals = Object.fromEntries(
    replay.views.map(({ index, timeline }) => [
      index.view,
      [timeline!.openedAt, timeline!.closedAt],
    ])
  );
  expect(intervals).toEqual(given.intervals);
  if (given.state === "legacy") return;
  for (const view of replay.views) {
    const placed = Object.values(view.blocks).flatMap((rows) =>
      rows.map((row) => runTime(view, row))
    );
    const [first, last] = [Math.min(...placed), Math.max(...placed)];
    expect([first, last]).toEqual(given.frames[view.index.view]!.map((t) => t + given.offset!));
    expect(first).toBeGreaterThanOrEqual(view.timeline!.openedAt);
    expect(last).toBeLessThanOrEqual(view.timeline!.closedAt ?? replay.duration!);
  }
});

it("plays every case to its last frame, and jumps to a step only in run time", async () => {
  const root = await write(...CLOCK_CASES);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline: true });
    for (const { id, basis, duration, screen } of CLOCK_CASES) {
      await page.goto(pathToFileURL(await generateReport(root, id)).href);
      const time = () => page.locator("#report").getAttribute("data-time");
      const step = page.locator('[data-step="review-order"]');
      expect(await step.isEnabled(), id).toBe(basis === "run");
      if (basis === "run") {
        await step.click();
        expect(await time(), id).toBe("1800");
      }
      // Seeks near the end and plays the rest.
      await page.locator("#scrubber").fill(String(duration - 400));
      await page.locator("#play").click();
      await expect.poll(time, { message: id, timeout: 5000 }).toBe(String(duration));
      const alice = page.locator('.view-cell[data-view="alice.web"]');
      if (screen === null) expect(await alice.count(), id).toBe(0);
      else
        await expect
          .poll(() => alice.frameLocator("iframe").locator("#clock").textContent(), { message: id })
          .toBe(screen);
    }
  } finally {
    await browser.close();
  }
}, 60_000);
