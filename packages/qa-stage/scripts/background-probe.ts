import type { Page } from "playwright";

export const animationFixture = `<!doctype html>
<style>
  @keyframes slide { to { transform: translateX(100px) } }
  div { animation: slide .8s infinite alternate }
</style>
<div>Moving</div><output></output>`;

export function measureScheduling(
  page: Page
): Promise<{ fps: number; meanInterval: number; maxGap: number }> {
  return page.evaluate(`(async () => {
    const start = performance.now();
    let last = start;
    let maxGap = 0;
    let frames = 0;
    let ticks = 0;
    let raf;
    function frame() {
      frames++;
      raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);
    const interval = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      document.querySelector("output").textContent = "tick-" + (++ticks);
    }, 50);
    await new Promise(resolve => setTimeout(resolve, 2000));
    cancelAnimationFrame(raf);
    clearInterval(interval);
    const duration = performance.now() - start;
    return { fps: frames * 1000 / duration, meanInterval: duration / ticks, maxGap };
  })()`);
}
