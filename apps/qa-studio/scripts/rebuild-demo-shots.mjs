import { writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const directory = new URL("./demo-assets/", import.meta.url);
await mkdir(directory, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 960, height: 600 },
    deviceScaleFactor: 1,
  });
  await page.route("**/*", (route) => route.abort());
  for (const [side, label] of [
    ["before", "Reserve a seat"],
    ["after", "Reservation confirmed"],
  ]) {
    await page.setContent(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Synthetic workshop</title><style>body{font:24px system-ui;margin:0;background:#edf4f0;color:#153b31}main{margin:64px;padding:40px;background:white;border-radius:20px}button{font:inherit;background:#153b31;color:white;padding:16px;border:0;border-radius:8px}</style><main><p>open-qa · synthetic evidence</p><h1>Paper boat workshop</h1><p>Avery Example · workshop-01</p><button>${label}</button><p>All people and events are invented.</p></main></html>`
    );
    await page.screenshot({ path: fileURLToPath(new URL(`${side}.png`, directory)) });
  }
  await writeFile(
    new URL("README.md", directory),
    "# Synthetic demo screenshots\n\nAuthored HTML in `../rebuild-demo-shots.mjs`, rendered locally with Playwright Chromium. No remote page, model, product UI or account. Rebuild from repo root: `pnpm --filter @corvo/qa-studio exec node scripts/rebuild-demo-shots.mjs`. Uses the OS system font, no copied image or font. PNG bytes can vary with Chromium and OS font versions. These files illustrate a repair and do not claim an actual model run.\n"
  );
} finally {
  await browser.close();
}
