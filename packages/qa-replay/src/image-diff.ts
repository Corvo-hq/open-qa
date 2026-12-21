export interface DiffBox {
  /** Fractions of the image size, from 0 to 1. */
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Regions that differ between two RGBA images of equal size. The images are compared in square
 * cells; touching changed cells merge into one box. Returns at most `limit` boxes, largest first.
 */
export function changedRegions(
  before: ArrayLike<number>,
  after: ArrayLike<number>,
  width: number,
  height: number,
  { cell = 12, threshold = 32, minPixels = 4, limit = 8 } = {}
): DiffBox[] {
  if (before.length !== after.length || before.length < width * height * 4) return [];
  const columns = Math.ceil(width / cell),
    rows = Math.ceil(height / cell);
  const changed = new Uint8Array(columns * rows);
  const counts = new Uint16Array(columns * rows);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const delta =
        Math.abs(before[i] - after[i]) +
        Math.abs(before[i + 1] - after[i + 1]) +
        Math.abs(before[i + 2] - after[i + 2]);
      if (delta > threshold) counts[Math.floor(y / cell) * columns + Math.floor(x / cell)]++;
    }
  for (let i = 0; i < counts.length; i++) changed[i] = counts[i] >= minPixels ? 1 : 0;
  const seen = new Uint8Array(columns * rows);
  const boxes: (DiffBox & { area: number })[] = [];
  for (let start = 0; start < changed.length; start++) {
    if (!changed[start] || seen[start]) continue;
    let minX = columns,
      minY = rows,
      maxX = 0,
      maxY = 0,
      area = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const index = stack.pop()!;
      const cx = index % columns,
        cy = Math.floor(index / columns);
      minX = Math.min(minX, cx);
      maxX = Math.max(maxX, cx);
      minY = Math.min(minY, cy);
      maxY = Math.max(maxY, cy);
      area++;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx,
            ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= columns || ny >= rows) continue;
          const next = ny * columns + nx;
          if (changed[next] && !seen[next]) {
            seen[next] = 1;
            stack.push(next);
          }
        }
    }
    const x = (minX * cell) / width,
      y = (minY * cell) / height;
    boxes.push({
      x,
      y,
      width: Math.min(1, ((maxX + 1) * cell) / width) - x,
      height: Math.min(1, ((maxY + 1) * cell) / height) - y,
      area,
    });
  }
  return boxes
    .sort((a, b) => b.area - a.area)
    .slice(0, limit)
    .map(({ area: _area, ...box }) => box);
}
