import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

declare const __QA_BUNDLED_RECORDER__: { version: string; script: string } | undefined;

let recorder: { version: string; script: string } | undefined;
function loadRecorder() {
  if (typeof __QA_BUNDLED_RECORDER__ !== "undefined") return __QA_BUNDLED_RECORDER__;
  if (!recorder) {
    const url = new URL("record.umd.min.cjs", import.meta.resolve("@rrweb/record"));
    recorder = {
      version: (
        JSON.parse(readFileSync(new URL("../package.json", url), "utf8")) as { version: string }
      ).version,
      script: readFileSync(fileURLToPath(url), "utf8"),
    };
  }
  return recorder;
}
export const recorderVersion = () => loadRecorder().version;
export function recordingScript(
  binding: string,
  control: string,
  sensitiveSelectors: readonly string[] = []
) {
  return `(() => {
    if (!/^https?:$/.test(location.protocol) || window !== window.top || window[${JSON.stringify(control)}]) return;
    ${loadRecorder().script}
    const bridge = window[${JSON.stringify(binding)}];
    let stop, timer, documentId, batch = [], pending = Promise.resolve(), starting;
    const flush = () => {
      if (batch.length && documentId) {
        const events = JSON.parse(JSON.stringify(batch)); batch = [];
        pending = Promise.all([pending, bridge({ kind: 'events', document: documentId, events })]).then(() => {});
      }
      return pending;
    };
    const start = () => starting ??= (async () => {
      documentId = await bridge({ kind: 'begin', browserTime: Date.now(), url: document.baseURI });
      if (!documentId) { starting = undefined; return; }
      const blocked = ${JSON.stringify(["[data-open-qa-redact]", "[contenteditable]", ...sensitiveSelectors].join(", "))};
      // Validate before starting a recording with an unusable privacy policy.
      document.querySelector(blocked);
      stop = rrwebRecord.record({
        emit: event => {
          // Unlike DOM/CSS snapshots, rrweb leaves FontFace URLs relative.
          // Resolve them while the originating document's base URL is known.
          if (event.type === 3 && event.data.source === 10 && !event.data.buffer) {
            event.data.fontSource = event.data.fontSource.replace(/url\\(([^)]+)\\)/g, (_, value) => {
              const url = value.trim().replace(/^['"]|['"]$/g, '');
              return 'url(' + JSON.stringify(new URL(url, document.baseURI).href) + ')';
            });
          }
          batch.push(event); if (batch.length >= 100) void flush();
        },
        checkoutEveryNms: 10000, maskAllInputs: true, blockSelector: blocked,
        recordCanvas: false, recordCrossOriginIframes: false,
        collectFonts: true, inlineStylesheet: true,
        sampling: { mousemove: 20, mouseInteraction: true }
      });
      if (!stop) throw new Error('Replay recorder did not start');
      timer = setInterval(() => { void flush(); }, 100);
      await flush();
    })();
    window[${JSON.stringify(control)}] = {
      start: () => start(),
      stop: async () => { await starting; clearInterval(timer); stop?.(); stop = undefined; await flush(); starting = undefined; }
    };
    addEventListener('pagehide', () => { stop?.(); stop = undefined; starting = undefined; clearInterval(timer); void flush(); });
    addEventListener('pageshow', event => { if (event.persisted) void start(); });
    void start();
  })();`;
}
