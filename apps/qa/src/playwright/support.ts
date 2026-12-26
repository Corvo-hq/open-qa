// Standalone helpers emitted alongside a spec. Consumer CI only imports Playwright
// and, when the scenario requests an accessibility audit, axe.
export const support = {
  inViewport: `export async function inViewport(locator: Locator) {
  return locator.filter({ visible: true }).evaluateAll(elements => elements.some(element => {
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight;
  }));
}`,
  brokenImages: `export async function brokenImages(page: Page) {
  return page.locator("img").evaluateAll(images => images.filter(image => {
    const box = image.getBoundingClientRect();
    const offscreen = box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth;
    if (image.loading === "lazy" && !image.complete && offscreen) return false;
    return !image.complete || image.naturalWidth === 0;
  }).map(image => image.currentSrc || image.src));
}`,
  observe: `export async function observe(page: Page) {
  const observed = { windows: 1, navigation: [] as string[], clicks: [] as string[], submissions: 0, media: 0 };
  page.context().on("page", () => observed.windows++);
  page.on("framenavigated", frame => {
    if (frame === page.mainFrame()) observed.navigation.push(frame.url());
  });
  await page.exposeFunction("recordUserEvent", (kind: string, value: string) => {
    if (kind === "click") observed.clicks.push(value);
    if (kind === "submit") observed.submissions++;
    if (kind === "play") observed.media++;
  });
  await page.addInitScript(() => {
    const record = (window as unknown as { recordUserEvent(kind: string, value: string): void }).recordUserEvent;
    document.addEventListener("click", event => {
      const target = (event.target as Element)?.closest("a, button, [role=button], input[type=submit]");
      if (target) record("click", (target.getAttribute("aria-label") || target.textContent || target.getAttribute("value") || "").trim());
    }, true);
    for (const kind of ["play", "submit"]) document.addEventListener(kind, () => record(kind, ""), true);
  });
  return observed;
}`,
};
