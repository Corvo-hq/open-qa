/**
 * How long a sheet a long press opened (`holdTaps`) takes no tap: any in its
 * first `anyMs`, and one whose finger came down before it opened (the finger
 * that held the row, let go over it) in its first `releaseMs`.
 */
export const HELD_SHEET = { anyMs: 300, releaseMs: 1000 } as const;

/**
 * Where ↑, ↓, Home or End moves focus among an action sheet's rows, from row
 * `at` (-1 when none has focus), passing over the held ones; null for any
 * other key or when every row is held. It stops at either end, as a menu does.
 */
export function actionSheetStep(key: string, at: number, held: readonly boolean[]): number | null {
  const rows = held.flatMap((isHeld, row) => (isHeld ? [] : [row]));
  const first = rows[0];
  const last = rows.at(-1);
  if (first === undefined || last === undefined) return null;
  if (key === "Home") return first;
  if (key === "End") return last;
  if (key === "ArrowDown") return rows.find((row) => row > at) ?? last;
  if (key === "ArrowUp") return at < 0 ? last : (rows.findLast((row) => row < at) ?? first);
  return null;
}
