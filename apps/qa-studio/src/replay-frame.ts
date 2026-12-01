export function frameHtml(js: string, css: string, nonce: string) {
  if (!/^[a-f0-9-]{36}$/.test(nonce)) throw new Error("Invalid frame nonce");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline' blob: data:; img-src data: blob:; font-src data: blob:; frame-src about:; connect-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer"><title>Recording</title><style>${css.replaceAll("</style", "<\\/style")}html,body{margin:0}#replay{position:relative;width:100%;overflow:hidden;pointer-events:none}#replay>[data-staging]{position:absolute!important;inset:0;opacity:0}</style></head><body><div id="replay" inert></div><script nonce="${nonce}">window.frameNonce=${JSON.stringify(nonce)};${js.replaceAll("</script", "<\\/script")}</script></body></html>`;
}
export function frameMessage(event: MessageEvent, source: Window | null, nonce: string) {
  return (
    source !== null &&
    event.source === source &&
    nonce.length > 0 &&
    event.data &&
    typeof event.data === "object" &&
    event.data.nonce === nonce
  );
}
