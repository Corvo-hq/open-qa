import { maskedScreenshot } from "./screenshot-mask";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import sharp from "sharp";
import type { ActionTarget } from "@corvo/qa-engine/protocol";
import { StageError } from "./drivers";
import type { ToolContext } from "./surface-adapter";

export interface PixelCoordinates {
  viewport: { width: number; height: number };
  image: { width: number; height: number };
  scale: { x: number; y: number };
}
export type PixelTarget = Extract<ActionTarget, { layer: "pixel" }> &
  PixelCoordinates & { point: { x: number; y: number } };
const screenshots = new WeakMap<Page, PixelCoordinates>();
export const SCREENSHOT_LONG_EDGE = 1568;

export function pixelCoordinates(page: Page): PixelCoordinates {
  const viewport = page.viewportSize()!;
  const scale = Math.min(1, SCREENSHOT_LONG_EDGE / Math.max(viewport.width, viewport.height));
  const image = {
    width: Math.max(1, Math.round(viewport.width * scale)),
    height: Math.max(1, Math.round(viewport.height * scale)),
  };
  return {
    viewport,
    image,
    scale: { x: image.width / viewport.width, y: image.height / viewport.height },
  };
}
export async function pixelScreenshot(page: Page, context: ToolContext) {
  const coordinates = pixelCoordinates(page);
  const { buffer, masked } = await maskedScreenshot(page, {
    type: "png",
    scale: "css",
    signal: context.signal,
  });
  const data = await sharp(buffer)
    .resize(coordinates.image.width, coordinates.image.height)
    .png()
    .toBuffer();
  screenshots.set(page, coordinates);
  return { data: data.toString("base64"), mimeType: "image/png" as const, masked, coordinates };
}
export function pixelTarget(page: Page, x: number, y: number): PixelTarget {
  const current = pixelCoordinates(page);
  const coordinates = screenshots.get(page) ?? current;
  if (
    coordinates.viewport.width !== current.viewport.width ||
    coordinates.viewport.height !== current.viewport.height
  )
    throw new StageError(400, "stale_screenshot", "Viewport changed; request a new screenshot");
  if (x < 0 || y < 0 || x >= coordinates.image.width || y >= coordinates.image.height)
    throw new StageError(400, "invalid_coordinates", "Coordinates are outside the screenshot");
  return {
    layer: "pixel",
    x,
    y,
    ...coordinates,
    point: { x: x / coordinates.scale.x, y: y / coordinates.scale.y },
  };
}
export async function movePointer(page: Page, target: PixelTarget) {
  await page.mouse.move(target.point.x, target.point.y, { steps: 12 });
}
export async function saveTargetCrop(
  page: Page,
  target: PixelTarget,
  dir: string,
  context: ToolContext
) {
  const { x, y } = target.point;
  const left = Math.max(0, Math.min(target.viewport.width - 1, Math.floor(x) - 48));
  const top = Math.max(0, Math.min(target.viewport.height - 1, Math.floor(y) - 48));
  const { buffer, masked, available } = await maskedScreenshot(page, {
    type: "png",
    scale: "css",
    clip: {
      x: left,
      y: top,
      width: Math.min(96, target.viewport.width - left),
      height: Math.min(96, target.viewport.height - top),
    },
    signal: context.signal,
  });
  if (!available) throw new Error("Target crop mask unavailable");
  const crop = `shots/${randomUUID()}-target.png`;
  await mkdir(join(dir, "shots"), { recursive: true });
  await writeFile(join(dir, crop), buffer);
  return { crop, cropMasked: masked };
}
