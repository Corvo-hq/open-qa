"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReplayIndex, ReplayEvent } from "@corvo/qa-engine/protocol";
import { CURSOR_PATH, type ReplayView } from "@corvo/qa-replay";
import "@corvo/qa-replay/cursor.css";
import type { ReportAssets } from "@corvo/qa-replay/resources";
import { Scan, Shrink } from "lucide-react";
import { Button } from "@/ui/components/button";

import { frameHtml, frameMessage } from "./replay-frame";
import { replaySelection, REPLAY_BUDGET } from "./run-time";
import type { RunDetail } from "./run-types";
export async function readJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, redirect: "manual", cache: "no-store" });
  if (response.status === 413) throw new Error("Recording too large.");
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
  const stage = useRef<HTMLDivElement>(null);
  const cursor = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<ReplayView["viewport"] | null>(null);
  const { width, height } = viewport ?? index?.viewport ?? { width: 1280, height: 720 };
  useEffect(() => {
    const host = stage.current;
    if (!host) return;
    const fit = () => {
      const scale = inspect ? 1 : Math.min(host.clientWidth / width, host.clientHeight / height);
      if (scale <= 0) return;
      host.style.setProperty("--replay-scale", String(scale));
      host.style.setProperty("--replay-display-scale", String(scale));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host);
    return () => observer.disconnect();
  }, [width, height, inspect, error, recording.state]);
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
      if (event.data.kind === "viewport") {
        const { width, height } = event.data;
        if ([width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 32768))
          setViewport((old) =>
            old?.width === width && old?.height === height ? old : { width, height }
          );
      }
      if (event.data.kind === "cursor" && cursor.current) {
        const { point } = event.data;
        const valid =
          point && [point.x, point.y].every((n) => Number.isFinite(n) && Math.abs(n) <= 32768);
        cursor.current.hidden = !valid;
        if (valid) {
          cursor.current.style.left = `${point.x}px`;
          cursor.current.style.top = `${point.y}px`;
          cursor.current.dataset.click = String(point.click === true);
        }
      }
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
  const loaded = useRef<{ key: string; ready: number; index: IndexData } | null>(null);
  useEffect(() => {
    if (selectionError) onFailure();
  }, [selectionError, onFailure]);
  useEffect(() => {
    if (!ready || !index || selectionError || error || !view) return;
    if (
      loaded.current?.key === key &&
      loaded.current.ready === ready &&
      loaded.current.index === index
    ) {
      setStatus("Seeking…");
      frame.current?.contentWindow?.postMessage(
        { nonce: nonce.current, kind: "seek", ...latest.current },
        "*"
      );
      return;
    }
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
      loaded.current = { key, ready, index };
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
  const timeline = index?.timeline;
  const outside =
    timeline && (t < timeline.openedAt || (timeline.closedAt != null && t > timeline.closedAt));
  const frameBox = {
    width,
    height,
    left: inspect ? 0 : "50%",
    top: inspect ? 0 : "50%",
    transform: inspect ? undefined : "translate(-50%, -50%) scale(var(--replay-scale, 1))",
  };
  const problem = error || selectionError;
  return (
    <section aria-label={`Recording: ${recording.label}`} className="relative min-w-0">
      <div className="absolute right-2 top-2 z-2">
        {view && !problem && (
          <Button
            variant="ghost"
            aria-pressed={inspect}
            aria-label={inspect ? "Fit" : "Original size"}
            title={inspect ? "Fit" : "Original size"}
            data-replay-size=""
            size="icon-sm"
            className="bg-canvas/80"
            onClick={() => setInspect(!inspect)}
          >
            {inspect ? <Shrink /> : <Scan />}
          </Button>
        )}
      </div>
      {recording.state !== "available" || problem ? (
        <div className="bg-surface-1 flex min-h-52 flex-col items-center justify-center gap-2 rounded-lg p-6 text-center">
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
        <div
          ref={stage}
          data-replay-stage=""
          className={
            inspect
              ? "relative w-full max-h-[65svh] overflow-auto"
              : "relative w-full max-h-[65svh] overflow-hidden"
          }
          style={{ aspectRatio: width + "/" + height }}
        >
          {outside && <p className="text-small p-4">Recording unavailable for this interval</p>}
          <iframe
            hidden={Boolean(outside)}
            ref={frame}
            title={`${recording.label} recording`}
            sandbox="allow-scripts"
            tabIndex={-1}
            referrerPolicy="no-referrer"
            srcDoc={html || undefined}
            className="bg-surface-1 block max-w-none border-0"
            style={{
              ...frameBox,
              position: inspect ? "relative" : "absolute",
              pointerEvents: inspect ? "auto" : "none",
            }}
          />
          <div
            hidden={Boolean(outside)}
            aria-hidden="true"
            className="pointer-events-none absolute z-1"
            style={frameBox}
          >
            <div ref={cursor} className="open-qa-cursor" hidden>
              <svg viewBox="0 0 32 32">
                <path d={CURSOR_PATH} />
              </svg>
            </div>
          </div>
        </div>
      )}
      <p role="status" className="sr-only">
        {problem || recording.state !== "available" ? "Recording unavailable" : status}
      </p>
      {(recording.warning || index?.warning) && (
        <p className="text-small text-fg-2 mt-2">{recording.warning || index?.warning}</p>
      )}
    </section>
  );
}
