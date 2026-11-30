"use client";
import { modelAccessLabel } from "@corvo/qa-inspect";
import { RunUsage } from "./run-usage";
import { RunHeals } from "./run-heals";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, CircleCheck, CircleHelp, CircleX } from "lucide-react";
import { Button } from "@/ui/components/button";
import { Input } from "@/ui/components/input";
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetBody,
} from "@/ui/components/sheet";
import { PageHeader } from "@/ui/kit/page-header";
import { StatusPill } from "@/ui/kit/status-pill";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/ui/kit/tabs";
import { formatZoned } from "@/ui/lib/format-time";
import { actorRows } from "@corvo/qa-replay";
import { ReplayViewPanel, readJson } from "./replay-view";
import { parseTime, timeLabel, stepAt } from "./run-time";
import { studioUrl, validId, type LinkQuery } from "./urls";
import type { RunDetail } from "./run-types";

function TimeField({ duration, onSeek }: { duration: number; onSeek: (t: number) => void }) {
  const [value, setValue] = useState(""),
    [error, setError] = useState(false);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const t = parseTime(value, duration);
        setError(t === null);
        if (t !== null) onSeek(t);
      }}
      className="flex flex-col gap-2"
    >
      <label htmlFor="go-time" className="text-small">
        Go to time
      </label>
      <div className="flex gap-2">
        <Input
          id="go-time"
          className="min-h-11"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="mm:ss.mmm"
          aria-invalid={error}
          aria-describedby={error ? "time-error" : undefined}
        />
        <Button variant="secondary" className="min-h-11" type="submit">
          Go
        </Button>
      </div>
      {error && (
        <p id="time-error" role="alert" className="text-small text-danger">
          Enter a time within this recording.
        </p>
      )}
    </form>
  );
}
function ActionSheet({
  label,
  title,
  children,
}: {
  label: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button variant="ghost" className="min-h-11">
          {label}
        </Button>
      </SheetTrigger>
      <SheetContent side="bottom">
        <SheetHeader>
          <SheetTitle>{title}</SheetTitle>
        </SheetHeader>
        <SheetBody>{children}</SheetBody>
      </SheetContent>
    </Sheet>
  );
}
export function RunDetailView({
  live = false,
  data,
  projectId,
  query,
  onQuery,
}: {
  live?: boolean;
  data: RunDetail;
  projectId: string;
  query: LinkQuery;
  onQuery: (q: LinkQuery) => void;
}) {
  const duration = data.duration ?? 0;
  const selected = data.steps.find((s) => s.id === query.step);
  const initial = Math.min(duration, query.t ?? selected?.seek ?? data.initialTime);
  const [t, setT] = useState(initial),
    [playing, setPlaying] = useState(false),
    [speed, setSpeed] = useState(1),
    [version, setVersion] = useState(0),
    [chosenStep, setStep] = useState(
      query.step ??
        (query.t === undefined ? data.steps.find((s) => s.status === "failed")?.id : undefined)
    ),
    [chosenView, setActiveView] = useState(
      [query.view, data.steps.find((s) => s.status === "failed")?.failureView].find(
        (id) => id && data.recordings.some((r) => r.view === id)
      ) ??
        data.recordings[0]?.view ??
        null
    ),
    [viewMenu, setViewMenu] = useState(false),
    [focusView, setFocusView] = useState(true),
    [phone, setPhone] = useState<boolean | null>(null),
    [preview, setPreview] = useState<number | null>(null);
  const [copyError, setCopyError] = useState(""),
    [downloadError, setDownloadError] = useState(""),
    [notice, setNotice] = useState(""),
    [downloading, setDownloading] = useState(false);
  const [events, setEvents] = useState(data.events),
    [nextEvent, setNextEvent] = useState(data.nextEvent),
    [eventError, setEventError] = useState(""),
    [loadingEvents, setLoadingEvents] = useState(false);
  const [eventSource, setEventSource] = useState(data.events);
  const latestEvents = useRef(data.events);
  useEffect(() => {
    latestEvents.current = data.events;
  }, [data.events]);
  if (eventSource !== data.events) {
    setEventSource(data.events);
    setEvents(data.events);
    setNextEvent(data.nextEvent);
    setEventError("");
  }
  const clock = useRef({ t: initial, at: 0, playing: false, speed: 1 });
  const base = `/api/projects/${projectId}/runs/${data.id}`;
  async function loadEvents() {
    if (nextEvent === null || loadingEvents) return;
    const abort = new AbortController(),
      timer = setTimeout(() => abort.abort(), 15000);
    const source = data.events;
    setLoadingEvents(true);
    setEventError("");
    try {
      const page = await readJson<{ events: RunDetail["events"]; nextEvent: number | null }>(
        `${base}/events?after=${nextEvent}`,
        abort.signal
      );
      if (latestEvents.current !== source) return;
      setEvents(page.events);
      setNextEvent(page.nextEvent);
    } catch {
      setEventError("Events unavailable. The current page is still shown. Try again.");
    } finally {
      clearTimeout(timer);
      setLoadingEvents(false);
    }
  }
  useEffect(() => {
    const media = window.matchMedia("(max-width: 767px)");
    const update = () => setPhone(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  const recordings = data.recordings;
  const activeView = chosenView ?? recordings[0]?.view ?? null;
  const selectedRecording = recordings.find((r) => r.view === activeView);
  const actor = selectedRecording?.actor;
  const step = chosenStep ?? stepAt(data.steps, t, actor);
  const interval = selectedRecording?.interval;
  const recording = selectedRecording ?? {
    ...data.recording,
    state: "unavailable" as const,
    view: null,
    warning: activeView ? "This view is not available." : null,
  };
  const keepPlaying = useCallback(() => {}, []);
  const now = useCallback(
    () =>
      Math.min(
        duration,
        Math.max(
          0,
          Math.floor(
            clock.current.t +
              (clock.current.playing
                ? (performance.now() - clock.current.at) * clock.current.speed
                : 0)
          )
        )
      ),
    [duration]
  );
  const linkQuery = (
    time: number,
    stepId = chosenStep ?? stepAt(data.steps, time, actor)
  ): LinkQuery => ({
    t: time,
    ...(stepId && validId(stepId) ? { step: stepId } : {}),
    ...(activeView ? { view: activeView } : {}),
  });
  const seek = (time: number, stepId = stepAt(data.steps, time, actor), viewId = activeView) => {
    setActiveView(viewId);
    const value = Math.min(duration, Math.max(0, Math.floor(time)));
    clock.current = { ...clock.current, t: value, at: performance.now(), playing: false };
    setPlaying(false);
    setT(value);
    setPreview(null);
    setStep(stepId);
    setVersion((v) => v + 1);
    onQuery({
      t: value,
      ...(stepId && validId(stepId) ? { step: stepId } : {}),
      ...(viewId ? { view: viewId } : {}),
    });
  };
  const toggle = () => {
    const value = now(),
      next = !clock.current.playing;
    if (next) setStep(undefined);
    clock.current = { ...clock.current, t: value, at: performance.now(), playing: next };
    setT(value);
    setPlaying(next);
    if (!next) onQuery(linkQuery(value));
  };
  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      let value = now();
      const gap = data.inactivity?.find((g) => g.start <= value && value < g.end);
      if (gap) {
        value = Math.min(duration, gap.end);
        clock.current = { ...clock.current, t: value, at: performance.now() };
        setVersion((v) => v + 1);
      }
      setT(value);
      if (value >= duration) {
        clock.current = { ...clock.current, t: value, playing: false };
        setPlaying(false);
      }
    }, 200);
    return () => clearInterval(timer);
  }, [playing, now, duration, data.inactivity]);
  const copy = async () => {
    const href = new URL(studioUrl(projectId, "runs", data.id, linkQuery(now())), location.origin)
      .href;
    try {
      await navigator.clipboard.writeText(href);
      setCopyError("");
      setNotice("Link copied");
    } catch {
      setCopyError(href);
    }
  };
  const download = async () => {
    setDownloading(true);
    setDownloadError("");
    const abort = new AbortController(),
      timer = setTimeout(() => abort.abort(), 15000);
    try {
      const response = await fetch(`${base}/report`, {
        redirect: "manual",
        signal: abort.signal,
        cache: "no-store",
      });
      if (
        !response.ok ||
        !response.headers.get("content-disposition")?.startsWith("attachment;") ||
        !response.headers.get("content-type")?.startsWith("text/html")
      )
        throw Error();
      const href = URL.createObjectURL(await response.blob()),
        a = document.createElement("a");
      a.href = href;
      a.download = `run-${data.id}.html`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      setNotice("Report downloaded");
    } catch {
      setDownloadError("Couldn't download report. Studio is unavailable.");
    } finally {
      clearTimeout(timer);
      setDownloading(false);
    }
  };
  const sharing = (
    <>
      <Button
        variant="secondary"
        className="min-h-11"
        aria-describedby="local-link-scope"
        onClick={() => void copy()}
      >
        Copy local link
      </Button>
      <Button
        variant="secondary"
        className="min-h-11"
        disabled={downloading}
        onClick={() => void download()}
      >
        {downloading ? "Downloading…" : "Download report"}
      </Button>
      <p id="local-link-scope" className="text-small text-fg-2">
        Opens at {timeLabel(t)} in this Studio session on this machine.
      </p>
      {copyError && (
        <div role="alert" className="space-y-2">
          <p className="text-small">Couldn&apos;t copy link. Select and copy it below.</p>
          <Input
            aria-label="Share link"
            readOnly
            value={copyError}
            onFocus={(e) => e.target.select()}
            className="min-h-11"
          />
        </div>
      )}
      {downloadError && (
        <div role="alert">
          <p className="text-small">{downloadError}</p>
          <a
            className="text-small inline-flex min-h-11 items-center underline"
            href={`${base}/report`}
            target="_blank"
            rel="noreferrer"
          >
            Open in browser
          </a>
        </div>
      )}
    </>
  );
  const failure = data.steps.find((s) => s.status === "failed");
  const player = useRef<HTMLElement>(null);
  const fullscreenButton = useRef<HTMLButtonElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const changed = () => {
      setFullscreen(document.fullscreenElement === player.current);
      if (!document.fullscreenElement) fullscreenButton.current?.focus();
    };
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);
  const currentIndex = data.steps.findIndex((s) => s.id === step);
  const previousStep = data.steps[currentIndex - 1],
    nextStep = data.steps[currentIndex + 1];
  const speedControl = (
    <label className="text-small flex min-h-11 items-center justify-between gap-4">
      Speed
      <select
        aria-label="Playback speed"
        className="border-control-border bg-surface-2 min-h-11 rounded-md border px-3"
        value={speed}
        onChange={(e) => {
          const value = now(),
            next = Number(e.target.value);
          clock.current = { ...clock.current, t: value, at: performance.now(), speed: next };
          setT(value);
          setSpeed(next);
        }}
      >
        {[0.5, 1, 1.5, 2].map((n) => (
          <option value={n} key={n}>
            {n}×
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="min-w-0 space-y-6 pb-6">
      <PageHeader title={data.title} back={{ href: studioUrl(projectId, "runs"), label: "Runs" }} />
      <section aria-label="Run result" className="space-y-3">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <StatusPill
            tone={data.status.tone}
            icon={
              data.status.status === "passed"
                ? CircleCheck
                : data.status.status === "failed"
                  ? CircleX
                  : CircleHelp
            }
            label={data.status.word}
          />
          <span className="text-small text-fg-2">
            {formatZoned(data.startedAt, { timeZone: data.timeZone })}
          </span>
          <span className="text-small text-fg-2">
            Run duration {data.runDuration == null ? "Not recorded" : timeLabel(data.runDuration)}
          </span>
          <span className="text-small text-fg-2">
            {data.target ?? "Test environment not recorded"}
          </span>
        </div>
        {data.reason && <p className="text-body wrap-anywhere">{data.reason}</p>}
        {data.status.status === "failed" && (
          <div className="bg-surface-1 flex flex-wrap items-center justify-between gap-3 rounded-lg p-4">
            <div className="min-w-0">
              <p className="text-small text-fg-2">Failed step</p>
              <p className="text-body wrap-anywhere">{failure?.name ?? "Not recorded"}</p>
              {!failure && (
                <p className="text-small text-fg-2">
                  Failure time not recorded. Starting at 00:00.
                </p>
              )}
              {failure && failure.failure === null && (
                <p className="text-small text-fg-2">Failure time not recorded. Using step start.</p>
              )}
              <p className="text-caption text-fg-3">
                Failure view: {failure?.failureView ?? "Not recorded"}
              </p>
            </div>
            <Button
              variant="secondary"
              className="min-h-11"
              disabled={!failure}
              onClick={() =>
                failure &&
                seek(failure.failure ?? failure.seek, failure.id, failure.failureView ?? activeView)
              }
            >
              Jump to failure
            </Button>
          </div>
        )}
      </section>
      <div className="flex flex-wrap items-center gap-3">{sharing}</div>
      <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(14rem,22rem)]">
        <section
          ref={player}
          tabIndex={0}
          aria-label="Run player"
          onKeyDown={(event) => {
            if (event.target === event.currentTarget && event.key === " " && duration > 0) {
              event.preventDefault();
              toggle();
            }
          }}
          className="border-hairline bg-surface-1 min-w-0 space-y-2 rounded-lg border p-3 fullscreen:overflow-auto"
        >
          {recordings.length > 0 && (
            <div className="flex flex-wrap items-center gap-3">
              <Sheet open={viewMenu} onOpenChange={setViewMenu}>
                <SheetTrigger asChild>
                  <Button
                    variant="secondary"
                    className="min-h-11 max-w-full"
                    aria-label={`Recording view ${recording.label}${activeView === failure?.failureView ? " Failure view" : ""}`}
                  >
                    <span className="truncate">{recording.label}</span>{" "}
                    {activeView === failure?.failureView && (
                      <span className="text-caption text-fg-2">Failure view</span>
                    )}
                  </Button>
                </SheetTrigger>
                <SheetContent side="bottom">
                  <SheetHeader>
                    <SheetTitle>Recording view</SheetTitle>
                    <SheetDescription>Switch views at the current time.</SheetDescription>
                  </SheetHeader>
                  <SheetBody>
                    {actorRows(recordings).map((row, i) => (
                      <section key={i} className="space-y-2">
                        <h3 className="text-small text-fg-2">
                          {row[0].actor ?? "Unassigned view"}
                        </h3>
                        {row.map((r) => (
                          <Button
                            key={r.view}
                            variant="ghost"
                            className="min-h-11 w-full justify-start"
                            aria-pressed={r.view === activeView}
                            onClick={() => {
                              const value = now();
                              setT(value);
                              setActiveView(r.view);
                              setStep(undefined);
                              setViewMenu(false);
                              const nextStep = stepAt(data.steps, value, r.actor);
                              onQuery({
                                t: value,
                                ...(nextStep && validId(nextStep) ? { step: nextStep } : {}),
                                ...(r.view ? { view: r.view } : {}),
                              });
                            }}
                          >
                            {r.view === activeView && (
                              <Check aria-hidden="true" className="size-4" />
                            )}
                            <span className="min-w-0 truncate">{r.label}</span>
                            <span className="text-caption text-fg-2">{r.type}</span>
                            {r.view === failure?.failureView && (
                              <span className="text-caption text-fg-2">Failure view</span>
                            )}
                          </Button>
                        ))}
                      </section>
                    ))}
                  </SheetBody>
                </SheetContent>
              </Sheet>
              <Button
                ref={fullscreenButton}
                variant="ghost"
                className="min-h-11"
                onClick={async () => {
                  try {
                    if (document.fullscreenElement) await document.exitFullscreen();
                    else await player.current?.requestFullscreen();
                  } catch {
                    setNotice("Full screen unavailable in this browser.");
                  }
                }}
              >
                {fullscreen ? "Exit full screen" : "Full screen"}
              </Button>
              {phone === false && recordings.length > 1 && (
                <Button
                  variant="secondary"
                  className="min-h-11"
                  aria-pressed={focusView}
                  onClick={() => setFocusView(!focusView)}
                >
                  {focusView ? "Compare views" : "Focus view"}
                </Button>
              )}
            </div>
          )}
          {phone === null ? (
            <p role="status" className="text-small text-fg-2">
              Loading recording…
            </p>
          ) : phone || focusView || recordings.length < 2 ? (
            <ReplayViewPanel
              key={recording.view ?? "unavailable"}
              base={base}
              recording={recording.view ? recording : activeView ? recording : data.recording}
              t={t}
              playing={playing}
              speed={speed}
              seekVersion={version}
              onFailure={keepPlaying}
            />
          ) : (
            <div className="grid min-w-0 gap-4 md:grid-cols-2">
              {actorRows(recordings).map((row, i) => (
                <section
                  key={i}
                  aria-label={row[0].actor ?? "Unassigned view"}
                  className={
                    row.length > 1 ? "min-w-0 space-y-3 md:col-span-2" : "min-w-0 space-y-3"
                  }
                >
                  <h2 className="text-small text-fg-2">{row[0].actor ?? "Unassigned view"}</h2>
                  <div
                    className={
                      row.length > 1 ? "grid min-w-0 gap-4 md:grid-cols-2" : "grid min-w-0 gap-4"
                    }
                  >
                    {row.map((r) => (
                      <ReplayViewPanel
                        key={r.view}
                        base={base}
                        recording={r}
                        t={t}
                        playing={playing}
                        speed={speed}
                        seekVersion={version}
                        onFailure={keepPlaying}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
          <p className="text-small text-fg-2" aria-label="Replay caption">
            {data.steps
              .filter((s) => s.seek <= t && (s.end === null || s.end >= t))
              .map((s) => `${s.actor}: ${s.name}`)
              .join(", ") || "No step at this time"}
          </p>
          {(duration > 0 || recordings.length > 0) && (
            <section aria-label="Playback controls" className="space-y-3">
              <label className="sr-only" htmlFor="playback-position">
                Playback position
              </label>
              <div aria-hidden="true" className="relative h-2">
                {duration > 0 &&
                  data.inactivity?.map((g) => (
                    <span
                      key={g.start}
                      title={`Skipping inactivity: ${timeLabel(g.start)}–${timeLabel(g.end)}`}
                      className="bg-fg-3 absolute inset-y-0 opacity-40"
                      style={{
                        left: (100 * g.start) / duration + "%",
                        width: (100 * (g.end - g.start)) / duration + "%",
                      }}
                    />
                  ))}
                {interval && duration > 0 && (
                  <>
                    <span
                      title="Before this view opened"
                      className="bg-surface-3 absolute inset-y-0 left-0"
                      style={{ width: Math.min(100, (100 * interval.openedAt) / duration) + "%" }}
                    />
                    {interval.closedAt !== null && (
                      <span
                        title="After this view closed"
                        className="bg-surface-3 absolute inset-y-0 right-0"
                        style={{
                          width: Math.max(0, 100 * (1 - interval.closedAt / duration)) + "%",
                        }}
                      />
                    )}
                  </>
                )}
                {duration > 0 &&
                  data.steps.map((entry, i) => (
                    <span
                      key={i}
                      title={entry.name}
                      className="bg-fg-3 absolute h-2 w-px"
                      style={{ left: Math.min(100, (entry.seek / duration) * 100) + "%" }}
                    />
                  ))}
                {duration > 0 && failure?.failure != null && (
                  <span
                    className="text-danger absolute -top-1 text-micro"
                    style={{ left: Math.min(98, (failure.failure / duration) * 100) + "%" }}
                  >
                    ◆
                  </span>
                )}
              </div>
              <input
                disabled={duration <= 0}
                id="playback-position"
                type="range"
                min={0}
                max={duration}
                step={1}
                value={preview ?? t}
                aria-valuetext={`${timeLabel(preview ?? t, true)} of ${timeLabel(duration, true)}`}
                className="accent-fg min-h-11 w-full touch-pan-y"
                onChange={(e) => setPreview(Number(e.target.value))}
                onPointerUp={(e) => seek(Number(e.currentTarget.value))}
                onPointerCancel={() => setPreview(null)}
                onKeyDown={(e) => {
                  const d = e.shiftKey ? 5000 : 1000;
                  if (
                    [
                      "ArrowRight",
                      "ArrowUp",
                      "ArrowLeft",
                      "ArrowDown",
                      "Home",
                      "End",
                      " ",
                    ].includes(e.key)
                  ) {
                    e.preventDefault();
                    if (e.key === " ") toggle();
                    else
                      seek(
                        e.key === "Home"
                          ? 0
                          : e.key === "End"
                            ? duration
                            : now() + (["ArrowRight", "ArrowUp"].includes(e.key) ? d : -d)
                      );
                  }
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="secondary"
                  className="min-h-11"
                  onClick={toggle}
                  disabled={duration <= 0}
                >
                  {playing ? "Pause" : "Play"}
                </Button>
                <Button
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => seek(now() - 5000)}
                  disabled={duration <= 0}
                >
                  Back 5s
                </Button>
                <Button
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => seek(now() + 5000)}
                  disabled={duration <= 0}
                >
                  Forward 5s
                </Button>
                <span className="text-small text-fg-2 ml-auto tabular-nums">
                  {timeLabel(preview ?? t)} of {timeLabel(duration)}
                </span>
                {live && <Button onClick={() => seek(duration)}>Go live</Button>}
                {speedControl}
                <ActionSheet label="More" title="Playback options">
                  <SheetDescription>Share and navigate this recording.</SheetDescription>
                  {duration > 0 && (
                    <>
                      <TimeField duration={duration} onSeek={seek} />
                    </>
                  )}
                </ActionSheet>
              </div>
              <div className="text-caption text-fg-3 flex flex-wrap gap-x-4 gap-y-1">
                <span>{data.recording.label}</span>
                {step && <span className="wrap-anywhere">{step}</span>}
              </div>
            </section>
          )}
        </section>
        <section aria-labelledby="steps-title" className="min-w-0">
          <div className="flex flex-wrap gap-1">
            <Button
              variant="ghost"
              className="min-h-11"
              disabled={!previousStep}
              onClick={() => previousStep && seek(previousStep.seek, previousStep.id)}
            >
              Previous step
            </Button>
            <Button
              variant="ghost"
              className="min-h-11"
              disabled={!nextStep}
              onClick={() => nextStep && seek(nextStep.seek, nextStep.id)}
            >
              Next step
            </Button>
          </div>
          <h2 id="steps-title" className="text-title-s mb-3 font-semibold">
            Steps
          </h2>
          {!data.steps.length && <p className="text-small text-fg-2">No steps recorded.</p>}
          <ol className="divide-hairline divide-y">
            {data.steps.map((s, i) => (
              <li key={`${s.id}:${i}`} className="flex min-w-0 items-center gap-2 py-2">
                <button
                  className="hover:bg-surface-1 flex min-h-11 min-w-0 flex-1 flex-col items-start rounded-md px-2 py-2 text-left"
                  onClick={() => seek(s.seek, s.id)}
                  aria-current={step === s.id ? "step" : undefined}
                >
                  <span className="text-body wrap-anywhere">{s.name}</span>
                  <span className="text-small text-fg-2 wrap-anywhere">
                    {s.actor} {timeLabel(s.seek)} {s.status}
                  </span>
                </button>
                <ActionSheet label="Step actions" title={s.name}>
                  <SheetDescription>{s.reason ?? "Recorded step times."}</SheetDescription>
                  <Button
                    variant="secondary"
                    className="min-h-11"
                    onClick={() => seek(s.seek, s.id)}
                  >
                    Start at {timeLabel(s.seek, true)}
                  </Button>
                  <Button
                    variant="secondary"
                    className="min-h-11"
                    disabled={s.end === null}
                    onClick={() => s.end !== null && seek(s.end, s.id)}
                  >
                    End {s.end === null ? "Not recorded" : timeLabel(s.end, true)}
                  </Button>
                  <Button
                    variant="secondary"
                    className="min-h-11"
                    disabled={s.failure === null}
                    onClick={() =>
                      s.failure !== null && seek(s.failure, s.id, s.failureView ?? activeView)
                    }
                  >
                    Failure {s.failure === null ? "Not recorded" : timeLabel(s.failure, true)}
                  </Button>
                </ActionSheet>
              </li>
            ))}
          </ol>
        </section>
      </div>
      <section aria-labelledby="details-title">
        <h2 id="details-title" className="text-title-s mb-3 font-semibold">
          Details
        </h2>
        <Tabs defaultValue="events">
          <TabsList aria-label="Run details" className="h-auto max-w-full flex-wrap">
            <TabsTrigger className="min-h-11" value="events">
              Events
            </TabsTrigger>
            <TabsTrigger className="min-h-11" value="runtime">
              Execution details
            </TabsTrigger>
            <TabsTrigger className="min-h-11" value="cost">
              Cost
            </TabsTrigger>
            {data.heals.length > 0 && (
              <TabsTrigger className="min-h-11" value="heals">
                Self-heal ({data.heals.length})
              </TabsTrigger>
            )}
          </TabsList>
          <TabsContent value="cost">
            <RunUsage
              usage={data.usage}
              access={data.modelAccess}
              breakdown={data.usageBreakdown}
            />
          </TabsContent>
          <TabsContent value="heals">
            <RunHeals heals={data.heals} base={base} />
          </TabsContent>
          <TabsContent value="events" className="mt-4">
            <ol className="max-h-96 space-y-1 overflow-auto">
              {events.map((e) => (
                <li key={e.seq}>
                  <button
                    className="hover:bg-surface-1 text-small flex min-h-11 w-full flex-col items-start rounded-md px-2 py-2 text-left"
                    onClick={() => seek(e.t, e.step)}
                  >
                    <span className="text-fg-2">
                      {timeLabel(e.t, true)} {e.kind}
                    </span>
                    {e.text && <span className="wrap-anywhere">{e.text}</span>}
                  </button>
                </li>
              ))}
            </ol>
            {eventError && (
              <p role="alert" className="text-small text-danger">
                {eventError}
              </p>
            )}
            {nextEvent !== null && (
              <Button
                variant="secondary"
                className="min-h-11 mt-3"
                disabled={loadingEvents}
                onClick={() => void loadEvents()}
              >
                {loadingEvents ? "Loading events…" : "Next events"}
              </Button>
            )}
          </TabsContent>
          <TabsContent value="runtime" className="mt-4">
            <dl className="text-small space-y-3">
              <div>
                <dt className="text-fg-2">Run ID</dt>
                <dd className="wrap-anywhere">{data.id}</dd>
              </div>
              <div>
                <dt className="text-fg-2">Main runtime</dt>
                <dd>
                  {data.runtime ?? "Not recorded"}
                  <span className="ml-4">{modelAccessLabel(data.modelAccess)}</span>
                </dd>
              </div>
              <div>
                <dt className="text-fg-2">Time zone</dt>
                <dd>{data.timeZone}</dd>
              </div>
            </dl>
          </TabsContent>
        </Tabs>
      </section>
      <p role="status" className="text-small text-fg-2">
        {notice}
      </p>
    </div>
  );
}
