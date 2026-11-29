import { parseThemePref } from "@/ui/theme";

export function signedOutHtml(preference?: string) {
  return recoveryHtml(
    "Session expired",
    "Session expired. Open the new URL from the CLI.",
    preference
  );
}

export function pageNotAvailableHtml(preference?: string) {
  return recoveryHtml(
    "Page not available.",
    "Open Studio from the CLI to return to your project.",
    preference,
    true
  );
}

function recoveryHtml(title: string, message: string, preference?: string, heading = false) {
  const theme = parseThemePref(preference);
  // Authenticated CSS and fonts are unavailable here; mirror the Signed out specimen inline.
  return `<!doctype html><html lang="en" data-theme="${theme}"><head>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="referrer" content="no-referrer"><title>${title}</title>
<style>
:root{color-scheme:dark;--canvas:#0a0a0b;--fg:#ededef;--hairline:rgba(255,255,255,.08)}
[data-theme="light"]{color-scheme:light;--canvas:#fff;--fg:#18181b;--hairline:rgba(0,0,0,.08)}
@media(prefers-color-scheme:light){[data-theme="system"]{color-scheme:light;--canvas:#fff;--fg:#18181b;--hairline:rgba(0,0,0,.08)}}
*{box-sizing:border-box}body{margin:0;background:var(--canvas);color:var(--fg);font:14px/20px Geist,system-ui,sans-serif}
main{max-width:720px;margin:0 auto;padding:32px 16px}.state{min-height:160px;padding:16px;border:1px solid var(--hairline);border-radius:8px;overflow-wrap:anywhere}h1{font-size:16px;line-height:24px;margin:0 0 8px}p{margin:0}
</style></head><body><main aria-label="Studio"><div class="state">${heading ? `<h1>${title}</h1>` : ""}<p>${message}</p></div></main></body></html>`;
}
