import { expect, it } from "vitest";
import { ScreenshotMaskWarning } from "./screenshot-mask-warning";

it.each([
  [true, true, false],
  [true, false, true],
  [true, undefined, true],
  [false, undefined, false],
] as const)("shows the warning for recorded=%s and masked=%s", (recorded, masked, warning) => {
  expect(Boolean(ScreenshotMaskWarning({ recorded, masked }))).toBe(warning);
});
