import { chromium } from "playwright";
import { maskedScreenshot, setScreenshotPolicy } from "../src/screenshot-mask";
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  for (const rows of [250, 3000])
    for (const selectors of [[], ["input", "[aria-label=account]"]]) {
      await page.setContent(
        "<input type=password><p>synthetic-token</p>" +
          "<div>Ordinary fixture text</div>".repeat(rows)
      );
      setScreenshotPolicy(page, new Set(["synthetic-token"]), selectors);
      const samples: number[][] = [[], []];
      for (let i = 0; i < 35; i++) {
        for (const masked of i % 2 ? [1, 0] : [0, 1]) {
          const start = performance.now();
          if (masked) {
            if (!(await maskedScreenshot(page)).masked) throw new Error("Unexpected mask fallback");
          } else await page.screenshot();
          if (i >= 5) samples[masked]!.push(performance.now() - start);
        }
      }
      for (const [i, s] of samples.entries()) {
        s.sort((a, b) => a - b);
        console.log(
          `rows=${rows} selectors=${selectors.length} ${i ? "Masked" : "Baseline"} n=${s.length} p50=${s[14]!.toFixed(1)}ms p95=${s[28]!.toFixed(1)}ms`
        );
      }
    }
} finally {
  await browser.close();
}
