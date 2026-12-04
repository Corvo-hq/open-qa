import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { atomicWrite } from "../adapters/local-files";
import { reportData } from "./data";
import { loadReport } from "./load";

let assets: Promise<{ js: string; css: string }> | undefined;
function browserAssets() {
  return (assets ??= (async () => {
    if (new URL(import.meta.url).pathname.endsWith(".js")) {
      const [js, css] = await Promise.all([
        readFile(new URL("./browser.js", import.meta.url), "utf8"),
        readFile(new URL("./browser.css", import.meta.url), "utf8"),
      ]);
      return { js, css };
    }
    const result = await build({
      entryPoints: [fileURLToPath(new URL("./browser.ts", import.meta.url))],
      bundle: true,
      write: false,
      outdir: "report",
      platform: "browser",
      format: "iife",
      target: "es2022",
      minify: true,
      legalComments: "inline",
    });
    const js = result.outputFiles.find((file) => file.path.endsWith(".js"))!.text;
    const css =
      result.outputFiles.find((file) => file.path.endsWith(".css"))!.text +
      (await readFile(new URL("./style.css", import.meta.url), "utf8"));
    return { js, css };
  })());
}
export async function generateReport(root: string, runId: string, projectId?: string) {
  const {
    events,
    replay,
    resources,
    healShots,
    executionSnapshot,
    classificationHistory,
    result,
    attemptAudit,
    trial,
    quarantined,
    quarantineOverdueSince,
  } = await loadReport(root, runId, projectId);
  const { js, css } = await browserAssets();
  const payload = JSON.stringify({
    data: reportData(events, { verdict: result?.verdict, reason: result?.reason }),
    replay,
    resources,
    healShots,
    executionSnapshot,
    classificationHistory,
    attemptAudit,
    trial: trial && {
      groupId: trial.group.groupId,
      planned: trial.group.planned,
      first: trial.first,
      final: trial.final,
      completed: trial.completed,
      finishedAt: trial.finishedAt,
      assumptions: trial.confidence.assumptions,
      counts: trial.counts,
    },
    quarantined,
    ...(quarantineOverdueSince !== null && { quarantineOverdueSince }),
  }).replaceAll("<", "\\u003c");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; frame-src 'self' about:; connect-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>open-qa · Run report</title><style>${css.replaceAll("</style", "<\\/style")}</style></head><body><main id="report"></main><script id="report-data" type="application/json">${payload}</script><script>${js.replaceAll("</script", "<\\/script")}</script></body></html>`;
  const path = join(root, "runs", runId, "report.html");
  await atomicWrite(path, html);
  return path;
}
