/** Whether text is cut short: wider than its box, or taller once clamped to lines. */
export function isCut(
  el: Pick<HTMLElement, "scrollWidth" | "clientWidth" | "scrollHeight" | "clientHeight">
): boolean {
  return el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight;
}
