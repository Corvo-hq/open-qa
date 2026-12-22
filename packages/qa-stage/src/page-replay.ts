import { maskedScreenshot } from "./screenshot-mask";
import type { Locator, Page } from "playwright";
import sharp from "sharp";
import type { ActionTarget } from "@corvo/qa-engine/protocol";
import { StageError } from "./drivers";
import { pixelCoordinates, pixelTarget, type PixelTarget } from "./page-pixels";
import type { ToolContext } from "./surface-adapter";

function unsafe(message: string): never {
  throw new StageError(409, "replay_target_changed", message);
}
export function semanticLocator(page: Page, target: ActionTarget): Locator {
  if (target.layer !== "semantic") return unsafe("Semantic target is required");
  if (target.role && target.name)
    return page.getByRole(target.role as Parameters<Page["getByRole"]>[0], {
      name: target.name,
      exact: true,
    });
  if (target.label) return page.getByLabel(target.label, { exact: true });
  return unsafe("Replay target has no stable semantic identity");
}
export async function replayLocator(
  page: Page,
  context: ToolContext,
  wait = false
): Promise<Locator> {
  const locator = semanticLocator(page, context.replay!.target!);
  if ((await locator.count()) > 1) return unsafe("Replay target is ambiguous");
  await locator.waitFor({
    state: "visible",
    signal: context.signal,
    ...(wait ? {} : { timeout: 5000 }),
  });
  if ((await locator.count()) !== 1) return unsafe("Replay target is ambiguous");
  return locator;
}
export async function verifyReplayCrop(page: Page, context: ToolContext): Promise<PixelTarget> {
  const { target, cropImage } = context.replay!;
  if (!target?.viewport || !cropImage || !/^[A-Za-z0-9+/]+={0,2}$/.test(cropImage))
    return unsafe("Replay target crop is unavailable");
  const current = pixelCoordinates(page);
  if (
    target.viewport.width !== current.viewport.width ||
    target.viewport.height !== current.viewport.height
  )
    return unsafe("Replay viewport changed");
  let pixel: PixelTarget;
  if (target.layer === "pixel") {
    if (
      target.image.width !== current.image.width ||
      target.image.height !== current.image.height ||
      (target.scale && (target.scale.x !== current.scale.x || target.scale.y !== current.scale.y))
    )
      return unsafe("Replay screenshot scale changed");
    pixel = pixelTarget(page, target.x, target.y);
    if (target.point && (pixel.point.x !== target.point.x || pixel.point.y !== target.point.y))
      return unsafe("Replay coordinates are inconsistent");
  } else {
    if (!target.point) return unsafe("Replay coordinates are unavailable");
    pixel = pixelTarget(page, target.point.x * current.scale.x, target.point.y * current.scale.y);
  }
  const left = Math.max(0, Math.min(current.viewport.width - 1, Math.floor(pixel.point.x) - 48));
  const top = Math.max(0, Math.min(current.viewport.height - 1, Math.floor(pixel.point.y) - 48));
  const width = Math.min(96, current.viewport.width - left),
    height = Math.min(96, current.viewport.height - top);
  const source = sharp(Buffer.from(cropImage, "base64"), { limitInputPixels: 96 * 96 });
  const metadata = await source.metadata();
  if (metadata.format !== "png" || metadata.width !== width || metadata.height !== height)
    return unsafe("Replay crop dimensions changed");
  const expected = await source.removeAlpha().raw().toBuffer();
  const capture = await maskedScreenshot(page, {
    type: "png",
    scale: "css",
    clip: { x: left, y: top, width, height },
    verifyPoint: pixel.point,
    signal: context.signal,
  });
  if (!capture.pointVerified) return unsafe("Replay mask unavailable");
  const actual = await sharp(capture.buffer).removeAlpha().raw().toBuffer();
  // Exact comparison deliberately rejects changed text, canvas contents and overlays.
  if (!expected.equals(actual)) return unsafe("Replay target image changed");
  return pixel;
}
