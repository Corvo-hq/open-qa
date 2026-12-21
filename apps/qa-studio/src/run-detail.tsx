"use client";
import { modelAccessLabel } from "@corvo/qa-inspect";
import { RunUsage } from "./run-usage";
import { RunHeals } from "./run-heals";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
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
import {
  actionCaption,
  actionMoment,
  actorRows,
  IDLE_DISPLAY_MS,
  playbackTimeline,
  type ReplayAction,
} from "@corvo/qa-replay";
import { PlayerSurface, type PlaybackPrefs } from "./player-surface";
import { ActionEvidence, ShotThumbnail } from "./action-evidence";
import { readableStepText, RunStepsPanel } from "./run-steps-panel";
import { ReplayViewPanel, readJson } from "./replay-view";
import {
  linkedSelection,
  narrationAt,
  parseTime,
  stepAt,
  timeLabel,
  viewForStep,
} from "./run-time";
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
const acceptanceLabels = {
  passed: "Passed",
  failed: "Failed",
  blocked: "Blocked",
  unexecuted: "Not run",
  uncovered: "Uncovered",
} as const;

function RunAcceptance({ suites }: { suites: NonNullable<RunDetail["acceptance"]> }) {
  return suites.map(({ source, revision, criteria }) => (
    <section key={source + revision} className="space-y-3">
      <h3 className="text-body font-semibold">Suite acceptance criteria</h3>
      <p className="text-muted-foreground text-small wrap-anywhere">{source}</p>
      {criteria.length === 0 && <p className="text-small">No acceptance criteria defined.</p>}
      <ul className="divide-y">
        {criteria.map((criterion) => (
          <li key={criterion.id} className="text-small space-y-2 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="wrap-anywhere font-medium">{criterion.id}</span>
              <span className="font-medium">{acceptanceLabels[criterion.status]}</span>
            </div>
            <p className="wrap-anywhere whitespace-pre-wrap">{criterion.text}</p>
            {criterion.source && (
              <p className="text-muted-foreground wrap-anywhere">{criterion.source}</p>
            )}
            {criterion.unexecutedFlows.length > 0 && (
              <p className="text-muted-foreground wrap-anywhere">
                No run recorded for {criterion.unexecutedFlows.join(", ")}.
              </p>
            )}
            {criterion.attempts.length > 0 && (
              <ul className="text-muted-foreground space-y-2">
                {criterion.attempts.map((attempt) => (
                  <li key={attempt.attemptId} className="wrap-anywhere">
                    <div className="flex flex-wrap gap-x-3">
                      <span className="font-medium">{attempt.flow}</span>
                      <span>{acceptanceLabels[attempt.status]}</span>
                      {attempt.owner && <span>Owner {attempt.owner}</span>}
                    </div>
                    {attempt.reason && <p>{attempt.reason}</p>}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  ));
}

// The playback clock reads wall time only in event handlers and timers.
const wall = () => performance.now();
const PREFS_KEY = "open-qa.replay.prefs";
const DEFAULT_PREFS: PlaybackPrefs = { compress: true, camera: true, effects: true, follow: true };
let prefsCache: { raw: string | null; prefs: PlaybackPrefs } = { raw: null, prefs: DEFAULT_PREFS };
const prefsListeners = new Set<() => void>();
function readPrefs(): PlaybackPrefs {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PREFS_KEY);
  } catch {
    return prefsCache.prefs;
  }
  if (raw === prefsCache.raw) return prefsCache.prefs;
  let stored: Record<string, unknown> = {};
  try {
    stored = JSON.parse(raw ?? "{}") as Record<string, unknown>;
  } catch {
    /* Unreadable preferences fall back to the defaults. */
  }
  const prefs = Object.fromEntries(
    Object.entries(DEFAULT_PREFS).map(([key, value]) => [
      key,
      typeof stored[key] === "boolean" ? stored[key] : value,
    ])
  ) as PlaybackPrefs;
  prefsCache = { raw, prefs };
  return prefs;
}
function writePrefs(prefs: PlaybackPrefs) {
  const raw = JSON.stringify(prefs);
  prefsCache = { raw, prefs };
  try {
    localStorage.setItem(PREFS_KEY, raw);
  } catch {
    /* Preferences last for this page when storage is unavailable. */
  }
  prefsListeners.forEach((listener) => listener());
}
function subscribePrefs(listener: () => void) {
  prefsListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    prefsListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}
// Focus mode keeps other views as live previews up to this many views; beyond it, previews are
// the latest screenshot so only the main view runs a replay.
const LIVE_THUMBNAILS = 4;
// Live previews refresh this often while playing instead of every frame.
const THUMBNAIL_STEP_MS = 1000;
// Keys typed into fields, menus and tab lists belong to those controls.
function ownsKeys(target: EventTarget | null, key: string) {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.closest(
      "input,select,textarea,[contenteditable=true],[role=dialog],[role=tablist],[role=menu]"
    )
  )
    return true;
  return key === " " && !!target.closest("button,a,summary,[role=button],[role=tab]");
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
  // Unaligned recordings play on their own clock: no run time, a link's included, may move them.
  const aligned = !data.unaligned;
  const selected = data.steps.find((s) => s.id === query.step);
  const initial = aligned
    ? Math.min(duration, query.t ?? selected?.seek ?? data.initialTime)
    : data.initialTime;
  const prefs = useSyncExternalStore(subscribePrefs, readPrefs, () => DEFAULT_PREFS);
  const updatePrefs = writePrefs;
  const followed = useRef<number | null>(null);
  const timeline = useMemo(
    () => playbackTimeline(duration, data.inactivity, prefs.compress ? IDLE_DISPLAY_MS : null),
    [duration, data.inactivity, prefs.compress]
  );
  const listedActions = useMemo(
    () => [...(data.actions ?? [])].sort((a, b) => actionMoment(a) - actionMoment(b)),
    [data.actions]
  );
  // The actions the player follows, labels and seeks to.
  const actions = useMemo(() => (aligned ? listedActions : []), [aligned, listedActions]);
  const [t, setT] = useState(initial),
    [playing, setPlaying] = useState(false),
    [speed, setSpeed] = useState(1),
    [rate, setRate] = useState(1),
    [evidence, setEvidence] = useState<ReplayAction | null>(null),
    [version, setVersion] = useState(0),
    [linked] = useState(() => linkedSelection(data.recordings, data.steps, query)),
    [chosenStep, setStep] = useState(linked.step),
    [chosenView, setChosenView] = useState(linked.view),
    // The actor whose step was chosen though none of its views were recorded.
    [absent, setAbsent] = useState(linked.absent ?? null),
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
  // The clock runs in display time; idle ranges are shorter there. Everything else is run time.
  const clock = useRef({ d: timeline.toDisplay(initial), at: 0, playing: false, speed: 1 });
  const shown = useRef(timeline);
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
  const setActiveView = useCallback((view: string | null, missingActor: string | null = null) => {
    setChosenView(view);
    setAbsent(missingActor);
  }, []);
  // A live run can still open that actor's view, and a run whose views have no actors has nobody
  // else's screen to confuse it with.
  const own = absent ? recordings.find((r) => r.actor === absent) : undefined;
  const unrecorded = own || !recordings.some((r) => r.actor) ? null : absent;
  const activeView = unrecorded ? null : (own?.view ?? chosenView ?? recordings[0]?.view ?? null);
  const selectedRecording = recordings.find((r) => r.view === activeView);
  const actor = unrecorded ?? selectedRecording?.actor;
  const actionsByView = useMemo(() => {
    const map = new Map<string, ReplayAction[]>();
    for (const a of actions) {
      const list = map.get(a.view);
      if (list) list.push(a);
      else map.set(a.view, [a]);
    }
    return map;
  }, [actions]);
  const viewActions = useMemo(
    () => actionsByView.get(activeView ?? "") ?? [],
    [actionsByView, activeView]
  );
  // The step of the action on screen; parallel actors can run overlapping steps.
  const stepFor = (time: number, view = activeView) => {
    if (!aligned) return undefined;
    const on = actionsByView.get(view ?? "") ?? [];
    const owner = view ? recordings.find((r) => r.view === view)?.actor : unrecorded;
    return stepAt(data.steps, time, owner, on.findLast((a) => a.start <= time)?.step);
  };
  const step = chosenStep ?? stepFor(t);
  const interval = selectedRecording?.interval;
  const recording = selectedRecording ?? {
    ...data.recording,
    state: "unavailable" as const,
    view: null,
    warning: activeView ? "This view is not available." : null,
  };
  const keepPlaying = useCallback(() => {}, []);
  const nowDisplay = useCallback(
    () =>
      Math.min(
        shown.current.duration,
        Math.max(
          0,
          clock.current.d +
            (clock.current.playing ? (wall() - clock.current.at) * clock.current.speed : 0)
        )
      ),
    []
  );
  const now = useCallback(
    () => Math.min(duration, Math.max(0, Math.floor(shown.current.toRun(nowDisplay())))),
    [duration, nowDisplay]
  );
  // Switching compression keeps the run time and moves the playhead to its new position.
  useEffect(() => {
    if (shown.current === timeline) return;
    const run = shown.current.toRun(nowDisplay());
    clock.current = { ...clock.current, d: timeline.toDisplay(run), at: wall() };
    shown.current = timeline;
  }, [timeline, nowDisplay]);
  const linkQuery = (time: number, stepId = chosenStep ?? stepFor(time)): LinkQuery => ({
    ...(aligned && { t: time }),
    ...(stepId && validId(stepId) ? { step: stepId } : {}),
    ...(activeView ? { view: activeView } : {}),
  });
  // A chosen step brings its actor's view along. Without one, the step is the one on screen in the
  // view it seeks to.
  const seek = (time: number, chosen?: string, view?: string | null) => {
    const target = data.steps.find((s) => s.id === chosen);
    const viewId = view ?? (target ? viewForStep(recordings, target, activeView) : activeView);
    setActiveView(viewId, viewId === null ? (target?.actor ?? unrecorded) : null);
    const value = Math.min(duration, Math.max(0, Math.floor(time)));
    const stepId = chosen ?? (aligned ? stepFor(value, viewId) : chosenStep);
    clock.current = {
      ...clock.current,
      d: shown.current.toDisplay(value),
      at: wall(),
      playing: false,
    };
    setPlaying(false);
    setT(value);
    setStep(stepId);
    setVersion((v) => v + 1);
    onQuery({
      ...(aligned && { t: value }),
      ...(stepId && validId(stepId) ? { step: stepId } : {}),
      ...(viewId ? { view: viewId } : {}),
    });
  };
  const skip = (direction: -1 | 1) => seek(shown.current.toRun(nowDisplay() + direction * 5000));
  const toggle = () => {
    const next = !clock.current.playing,
      atEnd = next && nowDisplay() >= shown.current.duration,
      display = atEnd ? 0 : nowDisplay(),
      value = atEnd ? 0 : now();
    if (next && aligned) setStep(undefined);
    clock.current = { ...clock.current, d: display, at: wall(), playing: next };
    setT(value);
    setPlaying(next);
    if (!next) onQuery(linkQuery(value));
  };
  // While playing, the view with the latest action comes to the front.
  const follow = useRef({ enabled: false, actions: [] as ReplayAction[], views: [] as string[] });
  useEffect(() => {
    follow.current = {
      enabled: prefs.follow && recordings.length > 1,
      actions,
      views: recordings.flatMap((r) => (r.view ? [r.view] : [])),
    };
  });
  // The playhead moves continuously; idle ranges just play faster (no jumps, no re-seeks).
  useEffect(() => {
    if (!playing) return;
    const tick = () => {
      const value = now();
      setT(value);
      setRate(Math.round(shown.current.rate(value) * 100) / 100);
      const { enabled, actions, views } = follow.current;
      const latest = enabled ? actions.findLast((a) => actionMoment(a) - 500 <= value) : undefined;
      if (latest && latest.seq !== followed.current) {
        followed.current = latest.seq;
        if (views.includes(latest.view)) setActiveView(latest.view);
      }
      if (nowDisplay() >= shown.current.duration) {
        clock.current = { ...clock.current, d: shown.current.duration, playing: false };
        setPlaying(false);
      }
    };
    const first = requestAnimationFrame(tick);
    const timer = setInterval(tick, 100);
    return () => {
      cancelAnimationFrame(first);
      clearInterval(timer);
    };
  }, [playing, now, nowDisplay, timeline, setActiveView]);
  const playbackRate = playing ? rate : 1;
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
              checked={shareTime && aligned}
              disabled={!aligned}
              onChange={(e) => {
                setShareTime(e.target.checked);
                setCopyError("");
                setNotice("");
              }}
            />
            {aligned
              ? `Start at current time (${timeLabel(t)})`
              : "Start at current time (off: not aligned with the run)"}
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
  const current = data.steps[currentIndex];
  const action = current?.actions?.findLast(
    (cue) => cue.t <= t && (!cue.view || !!unrecorded || cue.view === activeView)
  );
  function seekStep(target: RunDetail["steps"][number]) {
    if (aligned) return seek(target.seek, target.id);
    // Opens the step in the list, on its actor's view, and leaves the recording where it is.
    const viewId = viewForStep(recordings, target, activeView);
    setActiveView(viewId, viewId === null ? target.actor : null);
    setStep(target.id);
    onQuery({
      ...(validId(target.id) ? { step: target.id } : {}),
      ...(viewId ? { view: viewId } : {}),
    });
  }
  const recorded = (view: string) => recordings.some((r) => r.view === view);
  /** Jumps to the moment an action reaches the page, on its view when following views. */
  function seekAction(target: ReplayAction) {
    if (!recorded(target.view) && target.step) {
      followed.current = target.seq;
      seek(actionMoment(target), target.step);
      return;
    }
    const view =
      (prefs.follow || recordings.length < 2) && recorded(target.view) ? target.view : activeView;
    followed.current = target.seq;
    seek(actionMoment(target), undefined, view);
  }
  function stepAction(direction: -1 | 1) {
    const time = now();
    const target =
      direction > 0
        ? actions.find((a) => actionMoment(a) > time + 50)
        : actions.findLast((a) => actionMoment(a) < time - 50);
    if (target) seekAction(target);
  }
  function stepChapter(direction: -1 | 1) {
    if (!aligned) return;
    const time = now();
    const target =
      direction > 0
        ? data.steps.find((s, i) => s.seek > time + 50 || (i > currentIndex && s.seek >= time))
        : data.steps.findLast((s) => s.seek < time - 500);
    if (target) seekStep(target);
    else if (direction < 0 && current) seekStep(current);
  }
  const keys = useRef<(event: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    keys.current = (event) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || !duration)
        return;
      if (ownsKeys(event.target, event.key)) return;
      if (event.key === " ") toggle();
      else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        const direction = event.key === "ArrowRight" ? 1 : -1;
        if (event.shiftKey) skip(direction);
        else stepAction(direction);
      } else if (event.key === "[" || event.key === "]") stepChapter(event.key === "]" ? 1 : -1);
      else return;
      event.preventDefault();
    };
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => keys.current(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  // A manual choice holds until the agent acts again.
  function chooseView(view: string) {
    const value = now();
    followed.current = actions.findLast((a) => actionMoment(a) - 500 <= value)?.seq ?? null;
    setT(value);
    setActiveView(view);
    setStep(undefined);
    const nextStep = stepFor(value, view);
    onQuery({
      ...(aligned && { t: value }),
      view,
      ...(nextStep && validId(nextStep) ? { step: nextStep } : {}),
    });
  }
  // A view's actor without a step of its own says so, rather than borrowing another actor's.
  const noStep = actor ? `${actor} has no step at this time` : "No step at this time";
  const said = narrationAt(data.narration ?? [], t, current, actor);
  const liveAction = viewActions.findLast(
    (a) => a.start - 150 <= t && t < Math.max(a.end, actionMoment(a)) + 1500
  );
  const thumbTime = Math.floor(t / THUMBNAIL_STEP_MS) * THUMBNAIL_STEP_MS;
  const missing = selectedRecording?.missing;
  const overlayOptions = useMemo(
    () => ({ effects: prefs.effects, camera: prefs.camera }),
    [prefs.effects, prefs.camera]
  );
  const hole = missing?.find((r) => r.start <= t && t < r.end);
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
      {(data.reason || data.classification || data.status.status === "failed") && (
        <section aria-label="Run result" className="space-y-3">
          {data.reason && <p className="text-body wrap-anywhere">{data.reason}</p>}
          {data.classification && (
            <div className="space-y-1">
              <dl className="flex flex-wrap gap-x-4 gap-y-1">
                <div>
                  <dt className="text-small text-fg-2">Failure classification</dt>
                  <dd className="text-body wrap-anywhere">
                    {data.classification.category ?? "Unclassified"}
                  </dd>
                </div>
                <div>
                  <dt className="text-small text-fg-2">Classification status</dt>
                  <dd className="text-body capitalize">
                    {data.classification.status.replaceAll("-", " ")}
                  </dd>
                </div>
                {data.classification.taxonomy && (
                  <div>
                    <dt className="text-small text-fg-2">Taxonomy version</dt>
                    <dd className="text-body wrap-anywhere">
                      {data.classification.taxonomy.version}
                    </dd>
                  </div>
                )}
              </dl>
              <p className="text-small text-fg-2 wrap-anywhere">{data.classification.reason}</p>
            </div>
          )}
          {data.status.status === "failed" && (
            <div className="bg-surface-1 flex flex-wrap items-center justify-between gap-3 rounded-lg p-4">
              <div className="min-w-0">
                <p className="text-small text-fg-2">Failed step</p>
                <p className="text-body wrap-anywhere">{failure?.name ?? "Not recorded"}</p>
                {!aligned && (
                  <p id="jump-off" className="text-small text-fg-2">
                    Jumping is off: the recordings are not aligned with the run.
                  </p>
                )}
                {aligned && !failure && (
                  <p className="text-small text-fg-2">
                    Failure time not recorded. Starting at 00:00.
                  </p>
                )}
                {aligned && failure && failure.failure === null && (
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
                disabled={!failure || !aligned}
                aria-describedby={aligned ? undefined : "jump-off"}
                onClick={() =>
                  failure &&
                  seek(
                    failure.failure ?? failure.seek,
                    failure.id,
                    failure.failureView && recorded(failure.failureView)
                      ? failure.failureView
                      : undefined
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
        <Tabs asChild value={activeView ?? ""} onValueChange={chooseView}>
          <section
            ref={player}
            tabIndex={0}
            aria-label="Run player"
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
                {phone === false && recordings.length > 1 && !unrecorded && (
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
                nowDisplay={nowDisplay}
                timeline={timeline}
                prefs={prefs}
                onPrefs={updatePrefs}
                multiView={recordings.length > 1}
                missing={missing}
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
                  const display = nowDisplay();
                  clock.current = {
                    ...clock.current,
                    d: display,
                    at: wall(),
                    speed: next,
                  };
                  setT(now());
                  setSpeed(next);
                }}
                toggle={toggle}
                seek={seek}
                time={t}
                caption={
                  <>
                    {aligned ? (
                      <>
                        <p
                          className="flex min-w-0 items-baseline gap-2 font-medium"
                          title={current && readableStepText(current.name)}
                        >
                          <span className="truncate">
                            {current
                              ? currentIndex + 1 + ". " + readableStepText(current.name)
                              : noStep}
                          </span>
                          {current && (
                            <span className="text-caption shrink-0 opacity-70">
                              {current.status}
                            </span>
                          )}
                        </p>
                        <p
                          data-narration=""
                          aria-live={playing ? "off" : "polite"}
                          className="line-clamp-2 wrap-anywhere"
                          title={said && readableStepText(said.text)}
                        >
                          {said ? (
                            <>
                              <span className="opacity-70">{said.actor ?? "Agent"}: </span>
                              {readableStepText(said.text)}
                            </>
                          ) : (
                            <span className="opacity-70">
                              {current ? "No narration in this step yet" : ""}
                            </span>
                          )}
                        </p>
                        <p
                          className="flex min-w-0 items-center gap-2 opacity-80"
                          title={action && readableStepText(action.label)}
                        >
                          <span className="truncate">
                            {liveAction
                              ? actionCaption(liveAction)
                              : action
                                ? readableStepText(action.label)
                                : current
                                  ? "No action recorded"
                                  : "Waiting for a step"}
                          </span>
                          {liveAction && (liveAction.before || liveAction.after) && (
                            <button
                              type="button"
                              className="shrink-0 underline underline-offset-2"
                              onClick={() => setEvidence(liveAction)}
                            >
                              Before and after
                            </button>
                          )}
                        </p>
                      </>
                    ) : (
                      <p role="note" data-unaligned-note="" className="wrap-anywhere">
                        {data.unaligned}
                      </p>
                    )}
                    {hole && (
                      <p
                        role="note"
                        className="truncate"
                        style={{ color: "var(--player-missing)" }}
                        data-missing-note=""
                      >
                        Not recorded here: {hole.label}
                      </p>
                    )}
                  </>
                }
                options={
                  <ActionSheet label="More" title="Playback options">
                    <SheetDescription>Navigate this recording.</SheetDescription>
                    <Button variant="ghost" onClick={() => skip(-1)}>
                      Back 5s
                    </Button>
                    <Button variant="ghost" onClick={() => skip(1)}>
                      Forward 5s
                    </Button>
                    <Button variant="ghost" disabled={!aligned} onClick={() => stepAction(-1)}>
                      Previous action
                    </Button>
                    <Button variant="ghost" disabled={!aligned} onClick={() => stepAction(1)}>
                      Next action
                    </Button>
                    {duration > 0 && <TimeField duration={duration} onSeek={seek} />}
                  </ActionSheet>
                }
              >
                {phone === null ? (
                  <p role="status" className="text-small text-fg-2">
                    Loading recording…
                  </p>
                ) : unrecorded ? (
                  <section
                    aria-label={`Recording: ${unrecorded}`}
                    className="bg-surface-1 flex min-h-52 flex-col items-center justify-center gap-2 rounded-lg p-6 text-center"
                  >
                    <p role="status" className="text-body">
                      {unrecorded} has no recording
                    </p>
                    <p className="text-small text-fg-2">
                      The step&apos;s results and actions are still listed. Other views in this run:
                    </p>
                    <div className="flex flex-wrap justify-center gap-2">
                      {recordings.map(
                        (r) =>
                          r.view && (
                            <Button
                              key={r.view}
                              variant="secondary"
                              className="min-h-11"
                              onClick={() => chooseView(r.view!)}
                            >
                              Show {r.label}
                            </Button>
                          )
                      )}
                    </div>
                  </section>
                ) : phone || recordings.length < 2 || !selectedRecording ? (
                  <ReplayViewPanel
                    key={recording.view ?? "unavailable"}
                    base={base}
                    recording={recording.view ? recording : activeView ? recording : data.recording}
                    t={t}
                    playing={playing}
                    speed={speed * playbackRate}
                    seekVersion={version}
                    onFailure={keepPlaying}
                    actions={viewActions}
                    options={overlayOptions}
                  />
                ) : focusView ? (
                  // The active view is large; the others stay mounted as small previews.
                  <div className="grid min-w-0 gap-3 md:grid-cols-[minmax(0,1fr)_11rem]">
                    {recordings.map((r) => {
                      const main = r.view === activeView;
                      return (
                        <div
                          key={r.view}
                          data-view-preview={main ? undefined : r.view}
                          className={
                            main
                              ? "min-w-0 md:col-start-1 md:row-span-6 md:row-start-1"
                              : "relative min-w-0 md:col-start-2"
                          }
                        >
                          {!main && (
                            <p className="text-caption text-fg-2 truncate px-1 pb-1">
                              {r.actor && !r.label.startsWith(r.actor + ".") && r.label !== r.actor
                                ? r.actor + ": "
                                : ""}
                              {r.label}
                            </p>
                          )}
                          {main ? (
                            <ReplayViewPanel
                              base={base}
                              recording={r}
                              t={t}
                              playing={playing}
                              speed={speed * playbackRate}
                              seekVersion={version}
                              onFailure={keepPlaying}
                              actions={actions}
                              options={overlayOptions}
                            />
                          ) : recordings.length > LIVE_THUMBNAILS ? (
                            <ShotThumbnail
                              base={base}
                              actions={actionsByView.get(r.view ?? "") ?? []}
                              t={t}
                              label={r.label}
                              aligned={aligned}
                            />
                          ) : (
                            // Previews stay paused and jump once a second instead of playing.
                            <ReplayViewPanel
                              base={base}
                              recording={r}
                              t={playing ? thumbTime : t}
                              playing={false}
                              speed={1}
                              seekVersion={playing ? -1 - thumbTime : version}
                              onFailure={keepPlaying}
                              actions={actions}
                              options={overlayOptions}
                              thumbnail
                            />
                          )}
                          {!main && r.view && (
                            <button
                              type="button"
                              className="absolute inset-0 rounded-md focus-visible:outline-2"
                              aria-label={`Show ${r.label}`}
                              onClick={() => chooseView(r.view!)}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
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
                              speed={speed * playbackRate}
                              seekVersion={version}
                              onFailure={keepPlaying}
                              actions={actions}
                              options={overlayOptions}
                            />
                          ))}
                        </div>
                      </section>
                    ))}
                  </div>
                )}
              </PlayerSurface>
            </TabsContent>
          </section>
        </Tabs>
        <RunStepsPanel
          base={base}
          data={data}
          currentIndex={currentIndex}
          noStep={noStep}
          playing={playing}
          seekStep={seekStep}
          actions={listedActions}
          activeAction={liveAction?.seq ?? null}
          seekAction={seekAction}
          showEvidence={setEvidence}
        />
        <ActionEvidence action={evidence} base={base} onClose={() => setEvidence(null)} />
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
              {data.acceptance && (
                <TabsTrigger className="min-h-11" value="acceptance">
                  Acceptance criteria
                </TabsTrigger>
              )}
              {data.heals.length > 0 && (
                <TabsTrigger className="min-h-11" value="heals">
                  Self-heal ({data.heals.length})
                </TabsTrigger>
              )}
            </TabsList>
            {data.acceptance && (
              <TabsContent value="acceptance" className="mt-4">
                <RunAcceptance suites={data.acceptance} />
              </TabsContent>
            )}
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
                      className="enabled:hover:bg-surface-1 text-small flex min-h-11 w-full flex-col items-start rounded-md px-2 py-2 text-left"
                      disabled={!aligned}
                      title={data.unaligned}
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
