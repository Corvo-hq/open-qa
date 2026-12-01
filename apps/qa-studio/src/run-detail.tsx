"use client";
import { modelAccessLabel } from "@corvo/qa-inspect";
import { RunUsage } from "./run-usage";
import { RunHeals } from "./run-heals";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  CircleCheck,
  CircleHelp,
  CircleX,
  Share2,
  Link2,
  Download,
  CalendarClock,
  Timer,
  Layers,
} from "lucide-react";
import { Button } from "@/ui/components/button";
import { Popover } from "radix-ui";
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
import { PlayerSurface } from "./player-surface";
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
    [focusView, setFocusView] = useState(true),
    [phone, setPhone] = useState<boolean | null>(null);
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
    setStep(stepId);
    setVersion((v) => v + 1);
    onQuery({
      t: value,
      ...(stepId && validId(stepId) ? { step: stepId } : {}),
      ...(viewId ? { view: viewId } : {}),
    });
  };
  const skip = (direction: -1 | 1) => seek(now() + direction * 5000);
  const toggle = () => {
    const next = !clock.current.playing,
      value = next && now() >= duration ? 0 : now();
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
  const [shareTime, setShareTime] = useState(false);
  const copy = async () => {
    const href = new URL(
      studioUrl(projectId, "runs", data.id, shareTime ? linkQuery(now()) : {}),
      location.origin
    ).href;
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
    <Popover.Root
      onOpenChange={() => {
        setCopyError("");
        setDownloadError("");
        setNotice("");
      }}
    >
      <Popover.Trigger asChild>
        <Button variant="secondary" className="min-h-11">
          <Share2 /> Share
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label="Share run"
          align="end"
          collisionPadding={12}
          sideOffset={6}
          className="bg-surface-2 text-fg shadow-[var(--shadow-pop)] border-hairline z-50 grid w-72 max-w-[calc(100vw-2rem)] gap-2 rounded-lg border p-3"
        >
          <p className="text-small text-fg-2">This link opens in Studio on this machine only.</p>
          <label className="text-small flex min-h-11 items-center gap-2">
            <input
              type="checkbox"
              checked={shareTime}
              onChange={(e) => {
                setShareTime(e.target.checked);
                setCopyError("");
                setNotice("");
              }}
            />
            Start at current time ({timeLabel(t)})
          </label>
          <Button variant="secondary" onClick={() => void copy()}>
            <Link2 />
            Copy link
          </Button>
          <Button variant="ghost" disabled={downloading} onClick={() => void download()}>
            <Download />
            {downloading ? "Downloading…" : "Download report"}
          </Button>
          {notice && (
            <p className="text-small" role="status">
              {notice}
            </p>
          )}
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
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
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
  const current = data.steps[currentIndex];
  const action = current?.actions?.findLast(
    (cue) => cue.t <= t && (!cue.view || cue.view === activeView)
  );
  const stepList = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const list = stepList.current;
    const item = list?.children[currentIndex];
    if (!playing || !list || !item) return;
    const bounds = list.getBoundingClientRect(),
      row = item.getBoundingClientRect();
    if (row.top < bounds.top || row.height > bounds.height) list.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
  }, [currentIndex, playing]);
  function seekStep(target: RunDetail["steps"][number]) {
    const view =
      actor === target.actor
        ? activeView
        : (recordings.find((r) => r.actor === target.actor)?.view ?? activeView);
    seek(target.seek, target.id, view);
  }
  return (
    <div className="min-w-0 space-y-6 pb-6 max-md:[&>header]:grid max-md:[&>header]:grid-cols-[minmax(0,1fr)_auto] max-md:[&>header]:items-start">
      <PageHeader
        back={{ href: studioUrl(projectId, "runs"), label: "Runs" }}
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{data.title}</span>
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
          </span>
        }
        status={
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1.5">
              <CalendarClock className="size-4" aria-hidden="true" />
              <time dateTime={new Date(data.startedAt).toISOString()}>
                {formatZoned(data.startedAt, { timeZone: data.timeZone })}
              </time>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Timer className="size-4" aria-hidden="true" />
              <span className="sr-only">Run duration </span>
              {data.runDuration == null ? "Duration not recorded" : timeLabel(data.runDuration)}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Layers className="size-4" aria-hidden="true" />
              <span className="sr-only">Test environment </span>
              {data.target ?? "Environment not recorded"}
            </span>
          </div>
        }
        actions={sharing}
      />
      {(data.reason || data.status.status === "failed") && (
        <section aria-label="Run result" className="space-y-3">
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
                  <p className="text-small text-fg-2">
                    Failure time not recorded. Using step start.
                  </p>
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
                  seek(
                    failure.failure ?? failure.seek,
                    failure.id,
                    failure.failureView ?? activeView
                  )
                }
              >
                Jump to failure
              </Button>
            </div>
          )}
        </section>
      )}
      <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(14rem,22rem)]">
        <Tabs
          asChild
          value={activeView ?? ""}
          onValueChange={(view) => {
            const value = now();
            const actor = recordings.find((r) => r.view === view)?.actor;
            setT(value);
            setActiveView(view);
            setStep(undefined);
            const nextStep = stepAt(data.steps, value, actor);
            onQuery({
              t: value,
              view,
              ...(nextStep && validId(nextStep) ? { step: nextStep } : {}),
            });
          }}
        >
          <section
            ref={player}
            tabIndex={0}
            aria-label="Run player"
            onKeyDown={(event) => {
              if (
                (event.target === event.currentTarget ||
                  (event.key !== " " &&
                    event.target instanceof HTMLElement &&
                    !event.target.closest(
                      "input,select,textarea,[contenteditable=true],[role=dialog],[role=tablist]"
                    ))) &&
                [" ", "ArrowLeft", "ArrowRight"].includes(event.key) &&
                duration > 0
              ) {
                event.preventDefault();
                if (event.key === " ") toggle();
                else skip(event.key === "ArrowRight" ? 1 : -1);
              }
            }}
            className="bg-canvas min-w-0 space-y-2 [&:fullscreen]:flex [&:fullscreen]:flex-col"
          >
            {recordings.length > 1 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TabsList
                  aria-label="Recording views"
                  className="bg-surface-1 border-hairline max-w-full gap-0.5 rounded-lg border p-1"
                >
                  {recordings.map(
                    (r) =>
                      r.view && (
                        <TabsTrigger
                          key={r.view}
                          value={r.view}
                          className="text-small data-[state=active]:bg-canvas min-h-10 max-w-full rounded-md px-3 whitespace-normal data-[state=active]:shadow-sm"
                        >
                          <span className="wrap-anywhere">
                            {r.actor && !r.label.startsWith(r.actor + ".") && r.label !== r.actor
                              ? r.actor + ": "
                              : ""}
                            {r.label}
                          </span>
                          {r.view === failure?.failureView && (
                            <span className="sr-only">Failure view</span>
                          )}
                        </TabsTrigger>
                      )
                  )}
                </TabsList>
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
            <TabsContent
              forceMount
              value={activeView ?? ""}
              role={recordings.length > 1 ? "tabpanel" : "presentation"}
              tabIndex={-1}
              className="contents"
            >
              <PlayerSurface
                now={now}
                skip={skip}
                data={data}
                interval={interval}
                live={live}
                playing={playing}
                fullscreen={fullscreen}
                fullscreenButton={fullscreenButton}
                onFullscreen={async () => {
                  try {
                    if (document.fullscreenElement) await document.exitFullscreen();
                    else await player.current?.requestFullscreen();
                  } catch {
                    setNotice("Full screen unavailable in this browser.");
                  }
                }}
                speed={speed}
                onSpeed={(next) => {
                  const value = now();
                  clock.current = {
                    ...clock.current,
                    t: value,
                    at: performance.now(),
                    speed: next,
                  };
                  setT(value);
                  setSpeed(next);
                }}
                toggle={toggle}
                seek={seek}
                time={t}
                duration={duration}
                options={
                  <ActionSheet label="More" title="Playback options">
                    <SheetDescription>Navigate this recording.</SheetDescription>
                    <Button variant="ghost" onClick={() => skip(-1)}>
                      Back 5s
                    </Button>
                    <Button variant="ghost" onClick={() => skip(1)}>
                      Forward 5s
                    </Button>
                    {duration > 0 && <TimeField duration={duration} onSeek={seek} />}
                  </ActionSheet>
                }
              >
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
                        <h2 className="text-small bg-canvas text-fg-2 px-2">
                          {row[0].actor ?? "Unassigned view"}
                        </h2>
                        <div
                          className={
                            row.length > 1
                              ? "grid min-w-0 gap-4 md:grid-cols-2"
                              : "grid min-w-0 gap-4"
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
              </PlayerSurface>
            </TabsContent>
            <div className="min-w-0 text-small" aria-label="Replay caption">
              <p className="truncate font-medium" title={current?.name}>
                {current ? currentIndex + 1 + ". " + current.name : "No step at this time"}
              </p>
              <p className="text-fg-2 truncate" title={action?.label}>
                {action?.label ?? (current ? "No action recorded" : "Waiting for a step")}
              </p>
            </div>
          </section>
        </Tabs>
        <aside className="min-w-0 space-y-5">
          <section
            aria-labelledby="case-title"
            className="border-hairline space-y-2 rounded-lg border p-4"
          >
            <h2 id="case-title" className="text-title-s font-semibold">
              Test case
            </h2>
            <p className="text-caption text-fg-2 flex flex-wrap gap-x-3 wrap-anywhere">
              <code>{data.title}</code>
              <span>{data.testCase?.revision ?? "Definition unavailable"}</span>
            </p>
            {data.testCase && (
              <>
                <h3 className="text-body font-medium">{data.testCase.name}</h3>
                <p className="text-small wrap-anywhere">{data.testCase.story}</p>
              </>
            )}
            <dl className="text-small grid gap-2">
              <div>
                <dt className="text-fg-2">Prerequisites</dt>
                <dd className="wrap-anywhere">
                  {data.testCase
                    ? data.testCase.prerequisites.join(", ") || "None declared"
                    : "Not recorded"}
                </dd>
              </div>
              <div>
                <dt className="text-fg-2">Actors</dt>
                <dd className="wrap-anywhere">
                  {(data.testCase?.actors ?? [...new Set(data.steps.map((s) => s.actor))]).join(
                    ", "
                  ) || "Not recorded"}
                </dd>
              </div>
            </dl>
          </section>
          <section aria-labelledby="steps-title" className="min-w-0">
            <div className="flex flex-wrap gap-1">
              <Button
                variant="ghost"
                className="min-h-11"
                disabled={!previousStep}
                onClick={() => previousStep && seekStep(previousStep)}
              >
                Previous step
              </Button>
              <Button
                variant="ghost"
                className="min-h-11"
                disabled={!nextStep}
                onClick={() => nextStep && seekStep(nextStep)}
              >
                Next step
              </Button>
            </div>
            <h2 id="steps-title" className="text-title-s mb-3 font-semibold">
              Steps
            </h2>
            {!data.steps.length && <p className="text-small text-fg-2">No steps recorded.</p>}
            <ol
              ref={stepList}
              className="max-h-[60svh] space-y-1 overflow-y-auto overscroll-contain p-1"
            >
              {data.steps.map((s, i) => (
                <li key={s.id}>
                  <button
                    className="hover:bg-surface-1 aria-[current=step]:bg-surface-1 aria-[current=step]:border-fg-2 flex min-h-11 w-full min-w-0 flex-col gap-1 rounded-md border border-transparent p-3 text-left"
                    onClick={() => seekStep(s)}
                    aria-current={step === s.id ? "step" : undefined}
                  >
                    <span className="text-body flex w-full items-baseline gap-2 font-medium">
                      <span className="text-fg-2 tabular-nums">{i + 1}.</span>
                      <span className="min-w-0 flex-1 wrap-anywhere" title={s.name}>
                        {s.name}
                      </span>
                      <span className="text-small tabular-nums">{timeLabel(s.seek)}</span>
                    </span>
                    <span className="text-small wrap-anywhere">
                      {s.instruction ?? "Instruction unavailable"}
                    </span>
                    {s.checks?.length ? (
                      s.checks.map((check) => (
                        <span key={check} className="text-small text-fg-2 wrap-anywhere">
                          Verify: {check}
                        </span>
                      ))
                    ) : (
                      <span className="text-small text-fg-2">No assertion recorded</span>
                    )}
                    <span className="text-caption text-fg-2 flex flex-wrap gap-x-3 wrap-anywhere">
                      <span>{s.actor}</span>
                      <span>{s.status}</span>
                      {s.reason && <span>{s.reason}</span>}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
          </section>
        </aside>
      </div>
      <details className="border-hairline border-t pt-3">
        <summary className="text-body cursor-pointer py-2 font-medium">Run diagnostics</summary>
        <section aria-label="Run diagnostics">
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
      </details>
      <p role="status" className="text-small text-fg-2">
        {notice}
      </p>
    </div>
  );
}
