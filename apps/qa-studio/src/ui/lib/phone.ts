/**
 * Below 768 px a workspace page takes the phone layout: `max-md:` in CSS,
 * `useIsPhone()` in code. The two must agree, so this is the query Tailwind
 * writes for `max-md:`, in rem, which follows the browser's font size.
 */
export const PHONE_QUERY = "(width < 48rem)";

export type VisualViewportLike = Pick<VisualViewport, "height" | "offsetTop" | "scale">;

/**
 * `--app-h` and `--app-top` (`useAppHeight`): how tall the page is on screen
 * above the keyboard, and how far iOS pushed the page up to show a field.
 * iOS doesn't read `interactive-widget`, so this is how a bar at the bottom
 * stays on its keyboard. Pinch zoom also shrinks `visualViewport.height`, by
 * its scale; that isn't the keyboard, so the scale is taken back out, and a
 * zoomed page's offset is the reader panning, not iOS.
 */
export function appViewportOf(viewport: VisualViewportLike): {
  height: number;
  top: number;
} {
  const zoomed = viewport.scale > 1.001;
  return {
    height: Math.round(viewport.height * viewport.scale),
    top: zoomed ? 0 : Math.max(0, Math.round(viewport.offsetTop)),
  };
}

/**
 * `--toast-floor` for one bar (`useToastFloor`): `gap` px above the bar while
 * its top is in the lower half of the screen, pinned to the bottom or resting
 * under a short page's content. A bar CSS hides, one off the screen and one
 * higher up hold nothing: a toast at the bottom clears them, and never climbs
 * out of view.
 */
export function barFloorOf(
  bar: { top: number; bottom: number },
  viewportHeight: number,
  gap: number
): number | null {
  const shown = bar.bottom > bar.top;
  const low = bar.top >= viewportHeight / 2 && bar.top < viewportHeight;
  if (!shown || !low) return null;
  return Math.ceil(viewportHeight - bar.top) + gap;
}
