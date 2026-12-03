import type { RunEvent } from "@corvo/qa-engine/protocol";

export const CURSOR_PATH = "M2 2L25 18L15 19L19 28L14 30L10 21L4 27Z";

export interface CursorPoint {
  t: number;
  x: number;
  y: number;
  click: boolean;
}
export interface ViewTimeline {
  actor: string | null;
  type: "page" | "rendered" | null;
  openedAt: number;
  closedAt: number | null;
  cursors: CursorPoint[];
}

export function viewTimeline(events: readonly RunEvent[], view: string): ViewTimeline {
  const rows = events.filter((e) => e.view === view);
  const opened = rows.find((e) => e.kind === "view_opened");
  return {
    actor: opened?.actor ?? rows.find((e) => e.actor)?.actor ?? null,
    type: opened?.type ?? null,
    openedAt: opened?.t ?? 0,
    closedAt: rows.find((e) => e.kind === "view_closed")?.t ?? null,
    cursors: rows.flatMap((e): CursorPoint[] => {
      if (e.kind !== "action" || !e.target) return [];
      const target = e.target;
      const point =
        target.point ??
        (target.layer === "pixel"
          ? {
              x: (target.x * target.viewport.width) / target.image.width,
              y: (target.y * target.viewport.height) / target.image.height,
            }
          : undefined);
      return point
        ? [{ t: e.t, ...point, click: /(?:^|_)(?:click|tap|dblclick)$/.test(e.tool) }]
        : [];
    }),
  };
}

export function actorRows<T extends { actor: string | null }>(views: readonly T[]): T[][] {
  const rows = new Map<string | null, T[]>();
  for (const view of views) rows.set(view.actor, [...(rows.get(view.actor) ?? []), view]);
  const observers = rows.get(null);
  rows.delete(null);
  return [...rows.values(), ...(observers ? [observers] : [])];
}

export function cursorAt(points: readonly CursorPoint[], t: number) {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (points[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  const i = lo - 1;
  if (i < 0) {
    const { x, y } = points[0] ?? { x: 12, y: 12 };
    return { x, y, click: false };
  }
  const previous = points[i],
    next = points[i + 1];
  // Sparse clicks supply destinations. Hold during thinking time, then approach the target.
  const start = next ? Math.max(previous.t, next.t - 120) : previous.t;
  const fraction = next ? Math.max(0, (t - start) / (next.t - start)) : 0;
  let click = false;
  for (let j = i; j >= 0 && t - points[j].t < 250; j--) {
    if (points[j].click) {
      click = true;
      break;
    }
  }
  return {
    x: previous.x + ((next?.x ?? previous.x) - previous.x) * fraction,
    y: previous.y + ((next?.y ?? previous.y) - previous.y) * fraction,
    click,
  };
}

// A future desktop video adapter implements these run-relative millisecond operations.
export interface ReplayAdapter {
  seek(t: number, playing?: boolean): void;
  advance(t: number): void;
  setSpeed(speed: number): void;
  destroy(): void;
}

export class ReplayGroup implements ReplayAdapter {
  private readonly failed = new Set<ReplayAdapter>();
  private speed = 1;
  constructor(
    private readonly players: readonly ReplayAdapter[],
    private readonly onError: (index: number) => void
  ) {}
  private each(action: (player: ReplayAdapter) => void) {
    this.players.forEach((player, i) => {
      if (this.failed.has(player)) return;
      try {
        action(player);
      } catch {
        this.failed.add(player);
        try {
          player.destroy();
        } catch {
          /* A broken adapter must not stop its neighbours. */
        }
        this.onError(i);
      }
    });
  }
  seek(t: number, playing = false) {
    this.failed.clear();
    this.each((p) => {
      p.setSpeed(this.speed);
      p.seek(t, playing);
    });
  }
  advance(t: number) {
    this.each((p) => p.advance(t));
  }
  setSpeed(speed: number) {
    this.speed = speed;
    this.each((p) => p.setSpeed(speed));
  }
  destroy() {
    this.each((p) => p.destroy());
  }
}
