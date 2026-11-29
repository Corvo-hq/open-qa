// Dragging a bottom sheet down by its grabber or header (ui/sheet.tsx).
export const SHEET_DRAG = {
  /** Share of the sheet's height that closes it. */
  share: 0.25,
  /** px: a short sheet still needs this far. */
  minDistance: 64,
  /** px per ms, downwards: a flick closes it from `flickDistance`. */
  flickVelocity: 0.5,
  flickDistance: 16,
  /** ms: a finger still for longer before letting go didn't flick. */
  flickWithin: 100,
} as const;

/** How far the sheet sits below where it rests: never above it. */
export function sheetDragOffset(startY: number, y: number): number {
  return Math.max(0, Math.round(y - startY));
}

export function sheetClosesOnRelease({
  offset,
  height,
  velocity,
}: Readonly<{ offset: number; height: number; velocity: number }>): boolean {
  if (offset >= Math.max(SHEET_DRAG.minDistance, height * SHEET_DRAG.share)) return true;
  return velocity >= SHEET_DRAG.flickVelocity && offset >= SHEET_DRAG.flickDistance;
}
