"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReplayIndex, ReplayEvent } from "@corvo/qa-engine/protocol";
import type { ReplayView } from "@corvo/qa-replay";
import type { ReportAssets } from "@corvo/qa-replay/resources";
import { Button } from "@/ui/components/button";
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetBody,
} from "@/ui/components/sheet";
import { frameHtml, frameMessage } from "./replay-frame";
import { replaySelection, REPLAY_BUDGET } from "./run-time";
import type { RunDetail } from "./run-types";
export async function readJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, redirect: "manual", cache: "no-store" });
  if (response.status === 401) throw new Error("Session expired. Open the new URL from the CLI.");
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json"))
    throw new Error("Recording unavailable");
  return response.json() as Promise<T>;
}
type IndexData = {
  index: ReplayIndex;
  offset: number;
  viewport: ReplayView["viewport"];
  warning: string | null;
  timeline: ReplayView["timeline"];
};
type Chunk = { rows: ReplayEvent[]; resources: ReportAssets };
type ReplayViewProps = {
  base: string;
  recording: RunDetail["recording"];
  t: number;
  playing: boolean;
  speed: number;
  seekVersion: number;
  onFailure: () => void;
};
export function ReplayViewPanel(props: ReplayViewProps) {
  const [attempt, setAttempt] = useState(0),
    [failedSeek, setFailedSeek] = useState<number | null>(null);
  const currentSeek = useRef(props.seekVersion);
  useEffect(() => {
    currentSeek.current = props.seekVersion;
  }, [props.seekVersion]);
  const { onFailure } = props;
  const failed = useCallback(() => {
    setFailedSeek(currentSeek.current);
    onFailure();
  }, [onFailure]);
  // A new time navigation retries only failed panels, with fresh state and nonce.
  if (failedSeek !== null && failedSeek !== props.seekVersion) {
    setFailedSeek(null);
    setAttempt(attempt + 1);
  }
  return (
    <ReplayAttempt
      key={attempt}
      {...props}
      onFailure={failed}
      onRetry={() => {
        setFailedSeek(null);
        setAttempt((v) => v + 1);
      }}
    />
  );
}
function ReplayAttempt({
  base,
  recording,
  t,
  playing,
  speed,
  seekVersion,
  onFailure,
  onRetry,
}: ReplayViewProps & { onRetry: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null),
    nonce = useRef(""),
    latest = useRef({ t, playing, speed });
  useEffect(() => {
    latest.current = { t, playing, speed };
  });
  const [html, setHtml] = useState(""),
    [ready, setReady] = useState(0),
    [index, setIndex] = useState<IndexData | null>(null),
    [error, setError] = useState(""),
    [status, setStatus] = useState("Loading recording…"),
    [inspect, setInspect] = useState(false);
  const cache = useRef(new Map<number, Chunk>());
  const view = recording.view;
  useEffect(() => {
    if (!view) return;
    const abort = new AbortController();
    nonce.current = crypto.randomUUID();
    const channel = nonce.current,
      chunks = cache.current;
    function message(event: MessageEvent) {
      if (!frameMessage(event, frame.current?.contentWindow ?? null, channel)) return;
      if (event.data.kind === "ready") setReady((v) => v + 1);
      if (event.data.kind === "loaded") setStatus("Recording ready");
      if (event.data.kind === "error") {
        setError("Recording unavailable");
        onFailure();
      }
    }
    window.addEventListener("message", message);
    const timer = setTimeout(() => {
      setError("Recording timed out");
      onFailure();
      abort.abort();
    }, 15000);
    void Promise.all([
      fetch("/replay-runtime/replay-runtime.js", { signal: abort.signal, redirect: "error" }).then(
        (r) => {
          if (!r.ok) throw Error();
          return r.text();
        }
      ),
      fetch("/replay-runtime/replay-runtime.css", { signal: abort.signal, redirect: "error" }).then(
        (r) => {
          if (!r.ok) throw Error();
          return r.text();
        }
      ),
      readJson<IndexData>(`${base}/index?view=${encodeURIComponent(view)}`, abort.signal),
    ])
      .then(([js, css, data]) => {
        if (abort.signal.aborted) return;
        setIndex(data);
        setHtml(frameHtml(js, css, channel));
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) {
          setError(
            error instanceof Error && /^(Recording too large|Session expired)/.test(error.message)
              ? error.message
              : "Recording unavailable"
          );
          onFailure();
        }
      })
      .finally(() => clearTimeout(timer));
    return () => {
      abort.abort();
      clearTimeout(timer);
      chunks.clear();
      window.removeEventListener("message", message);
    };
  }, [base, view, onFailure]);
  let selection: number[] = [],
    selectionError = "";
  try {
    if (index) selection = replaySelection(index.index, t, index.offset, playing);
  } catch {
    selectionError = "Recording too large.";
  }
  const key = selection.join(",");
  useEffect(() => {
    if (selectionError) onFailure();
  }, [selectionError, onFailure]);
  useEffect(() => {
    if (!ready || !index || selectionError || error || !view) return;
    const abort = new AbortController(),
      timer = setTimeout(() => {
        setError("Recording timed out");
        onFailure();
        abort.abort();
      }, 15000);
    const selected = key ? key.split(",").map(Number) : [];
    for (const n of cache.current.keys()) if (!selected.includes(n)) cache.current.delete(n);
    void (async () => {
      await Promise.resolve();
      if (abort.signal.aborted) return;
      setStatus("Seeking…");
      const blocks: ReplayView["blocks"] = {};
      const resources: Record<string, ReportAssets> = {};
      let decoded = 0;
      for (const n of selected) {
        let chunk = cache.current.get(n);
        if (!chunk) {
          chunk = await readJson<Chunk>(
            `${base}/block?view=${encodeURIComponent(view)}&id=${n}`,
            abort.signal
          );
          if (abort.signal.aborted) return;
        }
        decoded += JSON.stringify(chunk).length * 2;
        if (decoded > REPLAY_BUDGET) {
          cache.current.clear();
          throw new Error("Recording too large");
        }
        cache.current.set(n, chunk);
        blocks[index.index.blocks[n].path] = chunk.rows;
        resources[index.index.blocks[n].path] = chunk.resources;
      }
      if (abort.signal.aborted) return;
      frame.current?.contentWindow?.postMessage(
        {
          nonce: nonce.current,
          kind: "load",
          view: { ...index, blocks },
          resources,
          ...latest.current,
        },
        "*"
      );
    })()
      .catch((error: unknown) => {
        if (!abort.signal.aborted) {
          setError(
            error instanceof Error && /^(Recording too large|Session expired)/.test(error.message)
              ? error.message
              : "Recording unavailable"
          );
          onFailure();
        }
      })
      .finally(() => clearTimeout(timer));
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [key, index, ready, base, view, playing, seekVersion, selectionError, error, onFailure]);
  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ nonce: nonce.current, kind: "speed", speed }, "*");
  }, [speed]);
  useEffect(() => {
    if (playing)
      frame.current?.contentWindow?.postMessage({ nonce: nonce.current, kind: "advance", t }, "*");
  }, [t, playing]);
  const problem = error || selectionError;
  return (
    <section aria-label="Recording" className="border-hairline min-w-0 border-y py-4">
      <div className="mb-3 flex items-center justify-between gap-3">
        <p className="text-small text-fg-2 wrap-anywhere">{recording.label}</p>
        {view && !problem && (
          <Sheet open={inspect} onOpenChange={setInspect}>
            <SheetTrigger asChild>
              <Button variant="ghost" className="min-h-11">
                Inspect
              </Button>
            </SheetTrigger>
            <SheetContent side="bottom">
              <SheetHeader>
                <SheetTitle>Inspect recording</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <SheetDescription>Scroll to inspect the recorded page.</SheetDescription>
                <Button
                  variant="secondary"
                  className="min-h-11 self-start"
                  onClick={() => setInspect(false)}
                >
                  Reset to fit
                </Button>
                <div className="overflow-auto">
                  {inspect && (
                    <iframe
                      ref={frame}
                      title={`${recording.label} recording`}
                      sandbox="allow-scripts"
                      tabIndex={-1}
                      referrerPolicy="no-referrer"
                      srcDoc={html || undefined}
                      className="bg-surface-1 border-0"
                      style={{
                        width: index?.viewport.width ?? 1000,
                        height: index?.viewport.height ?? 560,
                      }}
                    />
                  )}
                </div>
              </SheetBody>
            </SheetContent>
          </Sheet>
        )}
      </div>
      {recording.state !== "available" || problem ? (
        <div className="bg-surface-1 flex min-h-40 flex-col items-center justify-center gap-2 rounded-lg p-6 text-center">
          <p className="text-body">
            {problem ||
              (recording.state === "missing"
                ? "No recording available."
                : "Recording unavailable.")}
          </p>
          <p className="text-small text-fg-2">Results and recorded steps are still available.</p>
          {problem && (
            <Button variant="secondary" className="min-h-11" onClick={onRetry}>
              Retry recording
            </Button>
          )}
        </div>
      ) : (
        <div className={inspect ? "max-h-96 overflow-auto" : "overflow-hidden"}>
          {!inspect && (
            <iframe
              ref={frame}
              title={`${recording.label} recording`}
              sandbox="allow-scripts"
              tabIndex={-1}
              referrerPolicy="no-referrer"
              srcDoc={html || undefined}
              className="bg-surface-1 w-full rounded-lg border-0"
              style={{
                aspectRatio: index
                  ? `${index.viewport.width} / ${index.viewport.height}`
                  : "16 / 9",
                minWidth: inspect ? index?.viewport.width : undefined,
              }}
            />
          )}
        </div>
      )}
      <p role="status" className="text-caption text-fg-3 mt-2">
        {problem || recording.state !== "available" ? "Recording unavailable" : status}
      </p>
      {(recording.warning || index?.warning) && (
        <p className="text-small text-fg-2 mt-2">{recording.warning || index?.warning}</p>
      )}
    </section>
  );
}
