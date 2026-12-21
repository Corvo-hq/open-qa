"use client";
import { useEffect, useState } from "react";
import { actionMoment, changedRegions, type DiffBox, type ReplayAction } from "@corvo/qa-replay";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/ui/components/dialog";
import { timeLabel } from "./run-time";

const SAMPLE_WIDTH = 320;

function loadImage(src: string, signal: AbortSignal) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Screenshot unavailable"));
    signal.addEventListener("abort", () => reject(new Error("Canceled")), { once: true });
    image.src = src;
  });
}

// Both screenshots are drawn at the same small size and compared cell by cell in the browser.
async function compare(before: string, after: string, signal: AbortSignal) {
  const [a, b] = await Promise.all([loadImage(before, signal), loadImage(after, signal)]);
  const width = Math.min(SAMPLE_WIDTH, a.naturalWidth);
  const height = Math.max(1, Math.round((a.naturalHeight * width) / Math.max(1, a.naturalWidth)));
  const pixels = (image: HTMLImageElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Comparison unavailable");
    context.drawImage(image, 0, 0, width, height);
    return context.getImageData(0, 0, width, height).data;
  };
  return changedRegions(pixels(a), pixels(b), width, height, { cell: 8 });
}

function Shot({
  src,
  label,
  recorded,
  boxes,
}: {
  src: string;
  label: string;
  recorded: boolean;
  boxes: DiffBox[];
}) {
  const [failed, setFailed] = useState(false);
  return (
    <figure className="min-w-0 space-y-2">
      <figcaption className="text-small text-fg-2">{label}</figcaption>
      {!recorded || failed ? (
        <p className="text-small text-fg-2 border-hairline rounded-lg border p-4">
          {recorded ? "Screenshot unavailable." : "Not recorded"}
        </p>
      ) : (
        <div className="relative">
          {/* Local authenticated artifacts must not pass through Next's public image optimizer. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={label}
            onError={() => setFailed(true)}
            className="border-hairline block w-full rounded-lg border"
          />
          {boxes.map((box, i) => (
            <span
              key={i}
              aria-hidden="true"
              data-changed-region=""
              className="pointer-events-none absolute rounded-sm"
              style={{
                left: `${box.x * 100}%`,
                top: `${box.y * 100}%`,
                width: `${box.width * 100}%`,
                height: `${box.height * 100}%`,
                outline: "2px solid var(--player-error)",
                outlineOffset: "1px",
                background: "color-mix(in srgb, var(--player-error) 12%, transparent)",
              }}
            />
          ))}
        </div>
      )}
    </figure>
  );
}

/** Before and after screenshots of one action, side by side, with changed regions outlined. */
export function ActionEvidence({
  action,
  base,
  onClose,
}: {
  action: ReplayAction | null;
  base: string;
  onClose: () => void;
}) {
  const [result, setResult] = useState<{ seq: number; boxes: DiffBox[] | null } | null>(null);
  const [highlight, setHighlight] = useState(true);
  const src = (side: "before" | "after") => `${base}/shot?seq=${action?.seq}&side=${side}`;
  const comparable = !!action?.before && !!action.after;
  useEffect(() => {
    if (!action) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    if (!action.before || !action.after) return;
    const abort = new AbortController();
    compare(
      `${base}/shot?seq=${action.seq}&side=before`,
      `${base}/shot?seq=${action.seq}&side=after`,
      abort.signal
    )
      .then((boxes) => {
        if (!abort.signal.aborted) setResult({ seq: action.seq, boxes });
      })
      .catch(() => {
        if (!abort.signal.aborted) setResult({ seq: action.seq, boxes: null });
      });
    return () => abort.abort();
  }, [action, base]);
  const current = result && result.seq === action?.seq ? result : null;
  const boxes = current?.boxes ?? [];
  const status = !comparable
    ? ""
    : !current
      ? "Comparing screenshots…"
      : !current.boxes
        ? "Comparison unavailable"
        : current.boxes.length
          ? `${current.boxes.length} changed ${current.boxes.length === 1 ? "region" : "regions"}`
          : "No visible change";
  const shown = highlight ? boxes : [];
  return (
    <Dialog open={!!action} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-[min(72rem,calc(100%-2rem))]">
        <DialogHeader>
          <DialogTitle>{action?.label ?? "Action"}</DialogTitle>
          <DialogDescription className="flex flex-wrap gap-x-4 gap-y-1">
            {action && <span>At {timeLabel(action.start, true)}</span>}
            {action?.name && (
              <span>{action.role ? `${action.role} “${action.name}”` : action.name}</span>
            )}
            {action?.changed === false && <span>The page reported no change</span>}
          </DialogDescription>
        </DialogHeader>
        {action && (
          <div className="space-y-3">
            {/* Labels and captions mask typed secrets; these stored images are not masked. */}
            <p
              data-unmasked-screenshots=""
              className="text-small border-hairline bg-surface-2 rounded-lg border px-3 py-2"
            >
              <strong>Screenshots are not masked.</strong> They show the page as it was captured,
              including anything visible in its fields. Share them only where the run itself may be
              shared.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <label className="text-small flex min-h-11 items-center gap-2">
                <input
                  type="checkbox"
                  checked={highlight}
                  onChange={(e) => setHighlight(e.target.checked)}
                />
                Outline changes
              </label>
              <p role="status" className="text-small text-fg-2">
                {status}
              </p>
            </div>
            <div className="grid gap-4 md:grid-cols-2">
              <Shot src={src("before")} label="Before" recorded={action.before} boxes={shown} />
              <Shot src={src("after")} label="After" recorded={action.after} boxes={shown} />
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * A still preview of a view: the latest action screenshot at t. Used instead of a live replay
 * when a run has many views, so only the main view runs a replay.
 */
export function ShotThumbnail({
  base,
  actions,
  t,
  label,
  aligned = true,
}: {
  base: string;
  /** This view's actions, sorted by start. */
  actions: readonly ReplayAction[];
  t: number;
  label: string;
  /** False when nobody knows which screenshot belongs to `t`. */
  aligned?: boolean;
}) {
  const shown = actions.findLast((a) => a.after && actionMoment(a) <= t);
  return (
    <div
      data-shot-thumbnail=""
      className="bg-surface-2 border-hairline relative flex aspect-video items-center justify-center overflow-hidden rounded-md border"
    >
      {shown ? (
        // eslint-disable-next-line @next/next/no-img-element -- same-origin evidence PNG
        <img
          src={`${base}/shot?seq=${shown.seq}&side=after`}
          alt={`Screenshot of ${label} after ${shown.label}`}
          className="h-full w-full object-contain"
          loading="lazy"
          decoding="async"
        />
      ) : (
        <span className="text-caption text-fg-2 px-2 text-center">
          {aligned ? "No screenshot yet" : "No preview: not aligned with the run"}
        </span>
      )}
      {/* Screenshots are stored PNGs: unlike the replay, nothing in them is masked. */}
      <span
        data-unmasked-screenshots=""
        className="text-caption bg-canvas/80 text-fg-2 absolute right-1 bottom-1 rounded px-1"
      >
        Screenshot, not masked
      </span>
    </div>
  );
}
