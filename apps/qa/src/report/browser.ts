import { usageCost, modelAccessLabel, usageSections } from "@corvo/qa-inspect";
import { QA_STATUS } from "@corvo/qa-inspect/vocabulary";
import { ViewPlayer } from "@corvo/qa-replay/player";
import {
  runTime,
  actorRows,
  ownClockReason,
  ReplayGroup,
  viewTimeline,
  type ReplayBundle,
} from "@corvo/qa-replay";
import type { readExecutionSnapshot, RunEvent } from "@corvo/qa-engine/protocol";
import { statusIcon } from "./status-icon";
import { materializeResources, type ReportAssets } from "./resource-table";
import type { ClassificationHistory } from "@corvo/qa-inspect/server";
import type { ReportData } from "./data";

const {
  data,
  replay,
  executionSnapshot,
  classificationHistory,
  attemptAudit,
  trial,
  quarantined,
  quarantineOverdueSince,
  resources,
  healShots = {},
} = JSON.parse(document.getElementById("report-data")!.textContent!) as {
  data: ReportData;
  replay: ReplayBundle;
  executionSnapshot?: ReturnType<typeof readExecutionSnapshot>;
  classificationHistory?: ClassificationHistory;
  attemptAudit?: unknown;
  trial?: unknown;
  quarantined?: boolean;
  quarantineOverdueSince?: number;
  resources: ReportAssets;
  healShots?: Record<string, string>;
};
const resourceUrls = materializeResources(resources);
for (const view of replay.views)
  for (const rows of Object.values(view.blocks))
    for (const row of rows) row.event = resourceUrls.rewrite(row.event);
const root = document.getElementById("report")!;
root.innerHTML = `<header><div class="brand">open-qa <span>Run report</span></div><span class="offline">Offline report</span></header>
<section class="summary"><div><p class="eyebrow">Run result</p><h1><span id="verdict-icon" aria-hidden="true"></span> <span id="verdict"></span></h1><button id="go-failure" hidden>Go to failure</button><details id="run-details"><summary>Details</summary><p id="reason"></p><div id="classification" hidden><h3>Failure classification</h3><p id="classification-category"></p><p id="classification-reason"></p></div><pre id="status-sources"></pre><div id="run-providers" hidden><p>Declared providers</p><ul></ul></div><ul id="deadlock" hidden></ul></details></div><div id="metrics"></div></section>
<div id="warnings" role="status"></div>
<div class="workspace"><section class="playback"><div class="section-heading"><h2>Session replay</h2><select id="view" aria-label="Replay view"></select><button id="focus-view" aria-pressed="false">Focus view</button></div><div id="screen"></div>
<p id="recording-start" role="status" style="visibility:hidden"><span id="recording-start-text"></span> <button id="skip-recording">Skip to recording</button></p>
<div class="controls"><button id="play">Play</button><output id="time"></output><input id="scrubber" type="range" min="0" step="1" aria-label="Replay time"><label>Speed <select id="speed"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select></label></div>
<p id="caption"></p><h2>Timeline</h2><div id="timeline"></div></section><aside><h2>Steps <span id="step-count"></span></h2><div id="steps"></div></aside></div>
<section id="heals"><h2>Self-heal</h2></section>
<section id="reviewer" class="reviewer"><h2>Independent review</h2><p id="review-status"></p><div id="review-checks"></div><h3>Findings</h3><div id="review-findings"></div><details><summary>Review evidence and calibration</summary><pre id="review-calibration"></pre></details></section>
<div class="panels"><section><h2>Agent activity</h2><div id="agent" class="event-panel"></div></section><section><h2>Network</h2><div id="network" class="event-panel"></div></section><section><h2>Console</h2><div id="console" class="event-panel"></div></section></div><footer>Recorded page scripts are disabled. Missing recording data is shown above.</footer>`;
const get = <T extends HTMLElement>(id: string) => document.getElementById(id)! as T;
const text = (id: string, value: string) => {
  get(id).textContent = value;
};
const seconds = (t: number) => `${(t / 1000).toFixed(2)}s`;
text("verdict", data.status.word);
get("verdict-icon").append(statusIcon(data.status));

text("reason", data.reason ?? "Run event log");
if (attemptAudit || trial || quarantined) {
  const details = document.createElement("details");
  const heading = document.createElement("summary");
  heading.textContent = "Trial and attempt audit";
  const body = document.createElement("pre");
  body.textContent = JSON.stringify({ attemptAudit, trial, quarantined }, null, 2);
  details.append(heading, body);
  get("run-details").append(details);
}
if (classificationHistory?.classification) {
  const { category, reason, taxonomy } = classificationHistory.classification;
  const status = classificationHistory.status.replaceAll("-", " ");
  get("classification").hidden = false;
  text(
    "classification-category",
    [category ?? "Unclassified", status, taxonomy && `${taxonomy.project}@${taxonomy.version}`]
      .filter(Boolean)
      .join(" · ")
  );
  text("classification-reason", reason);
}
text("status-sources", JSON.stringify(data.status.sources, null, 2));
if (
  executionSnapshot?.status === "recorded" &&
  (executionSnapshot.snapshot.schemaVersion === 7 || executionSnapshot.snapshot.schemaVersion === 8)
) {
  const providers = executionSnapshot.snapshot.declared.capabilities.providers;
  const details = get("run-providers");
  const list = details.querySelector("ul")!;
  details.hidden = providers.length === 0;
  for (const provider of providers) {
    const item = document.createElement("li");
    item.textContent = `${provider.kind}/${provider.id} · ${provider.provider}@${provider.version}`;
    list.append(item);
  }
  if (executionSnapshot.snapshot.schemaVersion === 8) {
    const views = executionSnapshot.snapshot.observed.browserViews;
    if (views.length) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Observed browser settings";
      const body = document.createElement("pre");
      body.textContent = JSON.stringify(views, null, 2);
      details.append(summary, body);
      get("run-details").append(details);
    }
  }
}
if (data.webEvidence.length) {
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "Browser diagnostic artifacts";
  const list = document.createElement("ul");
  for (const { path, actor, view, step, seq } of data.webEvidence) {
    const item = document.createElement("li");
    item.textContent = [actor, view, step, `Event ${seq}`, `stage/${path}`]
      .filter(Boolean)
      .join(" · ");
    list.append(item);
  }
  details.append(summary, list);
  get("run-details").append(details);
}
if (data.deadlock) {
  get("deadlock").hidden = false;
  for (const lane of data.deadlock) {
    const item = document.createElement("li");
    item.textContent =
      lane.step === undefined
        ? `${lane.actor}: finished`
        : `${lane.actor} at step ${lane.step} waits for ${lane.waitsFor.join(", ")}`;
    get("deadlock").append(item);
  }
}
const metrics = [
  ["Duration", data.duration === null ? "Not recorded" : seconds(data.duration)],
  ["Actions", String(data.actions)],
  ...usageSections(data.usage, data.modelAccess, data.usageBreakdown).flatMap(
    ({ label, usage, access }) =>
      !usage && !label
        ? [["Usage", "Not recorded"]]
        : [
            [label, usageCost(usage, access)],
            [
              `${label} tokens`,
              usage ? `${usage.inputTokens} in, ${usage.outputTokens} out` : "Not recorded",
            ],
            [`${label} cache read tokens`, usage?.cacheReadTokens?.toString() ?? "Not recorded"],
            [`${label} cache write tokens`, usage?.cacheWriteTokens?.toString() ?? "Not recorded"],
          ]
  ),
  ["Runtime", data.runtime ?? "Not recorded"],
  ...(data.marker ? [["Marker", data.marker]] : []),
  ...(data.leases
    ? [
        [
          "Resources",
          data.leases.map((item) => `${item.actor}: ${item.kind}/${item.resource}`).join(", "),
        ],
      ]
    : []),
  ["Account", modelAccessLabel(data.modelAccess)],
];
for (const [label, value] of metrics) {
  const metric = document.createElement("div");
  const name = document.createElement("span");
  name.textContent = label;
  const content = document.createElement("strong");
  content.textContent = value;
  metric.append(name, content);
  get("metrics").append(metric);
}
const warnings = [...replay.warnings];
const quarantineDeadline = new Date(quarantineOverdueSince ?? NaN);
if (Number.isFinite(quarantineDeadline.getTime()))
  warnings.push(`Quarantine overdue since ${quarantineDeadline.toISOString()}`);
text("warnings", warnings.join("\n"));
get("warnings").hidden = !warnings.length;
text("step-count", String(data.steps.length));
const firstFailure = data.steps.find((step) => step.status === "failed");
const viewSelect = get<HTMLSelectElement>("view");
for (const view of replay.manifest?.views ?? []) {
  const option = document.createElement("option");
  option.value = view.view;
  const timeline = viewTimeline(data.events, view.view);
  option.textContent = `${timeline.actor ?? "Observers"}: ${view.view}${view.view === firstFailure?.failureView ? " · Failure view" : ""}`;
  viewSelect.append(option);
}
viewSelect.disabled = !viewSelect.options.length;
if (
  firstFailure?.failureView &&
  [...viewSelect.options].some((o) => o.value === firstFailure.failureView)
)
  viewSelect.value = firstFailure.failureView;
let player: ReplayGroup | undefined;
let focusView = false;
const phone = matchMedia("(max-width: 767px)");
let recordingStart: number | undefined;
let playing = false,
  time = 0,
  rate = 1,
  last = 0,
  frame = 0;
// Recordings on their own clock: nothing in run time may move or follow them.
const unaligned = ownClockReason(replay.clock);
const duration = Math.max(replay.duration ?? 0, 1);
/** Makes a button jump to a run time, or explains why it cannot. */
function jumpTo(button: HTMLButtonElement, jump: (event: MouseEvent) => void) {
  button.disabled = !!unaligned;
  if (unaligned) button.title = unaligned;
  else button.onclick = jump;
}
const scrubber = get<HTMLInputElement>("scrubber");
scrubber.max = String(duration);
const timed: { element: HTMLElement; t: number; panel: boolean }[] = [];
function eventLabel(event: RunEvent) {
  switch (event.kind) {
    case "agent_text":
      return event.text;
    case "action":
      return `${event.tool}, ${event.ok ? "ok" : "failed"}, ${event.ms}ms\n${JSON.stringify(event.args)}${event.error ? `\n${event.error}` : ""}`;
    case "network":
      return `${event.method} ${event.status ?? event.error ?? "pending"}, ${event.ms}ms\n${event.url}`;
    case "console":
      return `${event.level}: ${event.text}`;
    case "page_error":
      return event.message;
    case "step_finished":
      return `${event.step}: ${event.status}`;
    default:
      return `${event.kind}${event.step ? `, ${event.step}` : ""}`;
  }
}
function eventButton(event: RunEvent, parent: HTMLElement, panel: boolean) {
  const button = document.createElement("button");
  button.className = "event";
  button.classList.toggle("future", !unaligned);
  button.hidden = panel && !unaligned;
  button.dataset.seq = String(event.seq);
  button.textContent = `${seconds(event.t)}, ${eventLabel(event)}`;
  jumpTo(button, () => seek(event.t));
  timed.push({ element: button, t: event.t, panel });
  parent.append(button);
}
const eventsBySeq = new Map(data.events.map((event) => [event.seq, event]));
const reviews = data.events.filter((event) => event.kind === "reviewer_result");
const review = reviews.at(-1);
const reviewCounts = { completed: 0, incomplete: 0, skipped: 0 };
for (const entry of reviews) reviewCounts[entry.result.status]++;
const reviewStatus = reviewCounts.incomplete
  ? "incomplete"
  : reviewCounts.completed
    ? "completed"
    : "skipped";
const unknownChecks = reviews.flatMap((entry) =>
  entry.result.status === "incomplete"
    ? entry.result.checks.filter((check) => check.status === "unknown")
    : []
);
text(
  "review-status",
  review
    ? `Reviewer ${reviewStatus} · ${review.originalVerdict} → ${review.verdict} · ${reviewCounts.completed} completed · ${reviewCounts.incomplete} incomplete · ${reviewCounts.skipped} skipped${unknownChecks.length ? ` · unresolved: ${unknownChecks.map((check) => `${check.actor}/${check.step}: ${check.item}`).join(", ")}` : ""}`
    : "Reviewer incomplete · No review was recorded for this run"
);
if (review) {
  text(
    "review-calibration",
    JSON.stringify(
      reviews.map((entry) => entry.result.evidence ?? {}),
      null,
      2
    )
  );
  const referenceButtons = (parent: HTMLElement, seqs: number[], shots: string[]) => {
    for (const seq of seqs) {
      const button = document.createElement("button");
      button.textContent = `Event #${seq}`;
      const event = eventsBySeq.get(seq);
      if (event) jumpTo(button, () => seek(event.t));
      else button.disabled = true;
      parent.append(button);
    }
    if (shots.length) {
      const paths = document.createElement("p");
      paths.textContent = `Screenshot paths: ${shots.join(", ")}`;
      parent.append(paths);
    }
  };
  for (const [index, entry] of reviews.entries()) {
    const batch = document.createElement("p");
    batch.textContent = `Batch ${index + 1}/${reviews.length} · ${entry.result.status} · ${entry.result.reason}`;
    get("review-checks").append(batch);
  }
  for (const check of reviews.flatMap((entry) => entry.result.checks)) {
    const row = document.createElement("p");
    row.textContent = `${check.actor}/${check.step} · ${check.item}: ${check.status} · ${check.reason} `;
    referenceButtons(row, check.eventSeqs, check.shots);
    get("review-checks").append(row);
  }
  for (const finding of reviews.flatMap((entry) => entry.result.findings)) {
    const row = document.createElement("article");
    const description = document.createElement("p");
    description.textContent = `${finding.severity} · ${finding.category} · ${finding.actor ?? "unknown actor"}/${finding.step ?? "unknown step"}: ${finding.description}`;
    row.append(description);
    referenceButtons(row, finding.eventSeqs, finding.shots);
    get("review-findings").append(row);
  }
  if (!reviews.some((entry) => entry.result.findings.length))
    text("review-findings", reviewStatus === "completed" ? "No findings" : "Findings unavailable");
}
for (const event of data.events) eventButton(event, get("timeline"), false);
for (const [id, entries] of [
  ["agent", data.agent],
  ["network", data.network],
  ["console", data.console],
] as const) {
  for (const seq of entries) eventButton(eventsBySeq.get(seq)!, get(id), true);
  const empty = document.createElement("p");
  empty.className = "empty";
  empty.textContent = unaligned ? "No events" : "No events at this time";
  empty.hidden = !!unaligned && entries.length > 0;
  get(id).append(empty);
}
if (unaligned) {
  const note = document.createElement("p");
  note.className = "note";
  note.textContent = "Jumping is off: the recordings are not aligned with the run.";
  get("steps").append(note);
}
for (const step of data.steps) {
  const details = document.createElement("details");
  details.open = step.status === "failed";
  details.className = `step ${step.status}`;
  details.dataset.start = String(step.start);
  details.dataset.end = String(step.end ?? duration);
  const summary = document.createElement("summary");
  const jump = document.createElement("button");
  const stepStatus = QA_STATUS[step.status];
  const icon = statusIcon(stepStatus);
  jump.append(icon, document.createTextNode(` ${stepStatus.word}: ${step.id}`));
  jump.dataset.step = step.id;
  jumpTo(jump, (event) => {
    event.preventDefault();
    seek(step.seek);
  });
  summary.append(jump);
  const info = document.createElement("p");
  info.textContent = `Actor: ${step.actor}, methods: ${step.methods.join(", ") || "No actions"}, actions: ${step.actions}, duration: ${step.duration == null ? "Not recorded" : seconds(step.duration)}`;
  details.append(summary, info);
  for (const [label, target] of [
    ["End", step.end],
    ["Failure", step.failure],
  ] as const) {
    const action = document.createElement("button");
    action.textContent = target === null ? `${label}: Not recorded` : `${label} ${seconds(target)}`;
    action.disabled = true;
    action.dataset.stepAction = label.toLowerCase();
    if (target !== null)
      jumpTo(action, () => {
        if (
          label === "Failure" &&
          step.failureView &&
          [...viewSelect.options].some((o) => o.value === step.failureView)
        ) {
          viewSelect.value = step.failureView;
          selectView();
        }
        seek(target);
      });
    details.append(action);
  }
  if (step.reason) {
    const reason = document.createElement("p");
    reason.textContent = step.reason;
    details.append(reason);
  }
  for (const event of step.evidence) {
    const evidence = document.createElement("pre");
    evidence.textContent = JSON.stringify(
      { condition: event.condition, result: event.result },
      null,
      2
    );
    details.append(evidence);
  }
  get("steps").append(details);
}
get("heals").hidden = data.heals.length === 0;
for (const event of data.heals) {
  const details = document.createElement("section");
  details.className = "step";
  get("heals").append(details);
  const label = document.createElement("p");
  label.style.overflowWrap = "anywhere";
  label.textContent = `${event.step} · Self-heal ${QA_STATUS[event.outcome].word} · ${event.mode} · source v${event.sourceVersion} · cache ${event.cache}${event.version ? ` v${event.version}` : ""}${event.cacheId ? ` · ${event.cacheId}` : ""}`;
  details.append(label);
  const identity = document.createElement("p");
  identity.textContent = `Heal runtime: ${event.runtime ?? "Not recorded"} · Model: ${event.model ?? "Not recorded"} · Access: ${modelAccessLabel(event.modelAccess)}`;
  details.append(identity);
  for (const [caption, path, masked] of [
    ["Before healing", event.beforeShot, event.beforeShotMasked],
    ["After healing", event.shot, event.shotMasked],
  ] as const) {
    if (!path || !healShots[path]) {
      const missing = document.createElement("p");
      missing.textContent = `${caption}: ${path ? "Screenshot unavailable" : "Not recorded"}`;
      details.append(missing);
      continue;
    }
    const image = document.createElement("img");
    image.alt = `${caption}: ${event.step}`;
    image.src = healShots[path];
    image.style.maxWidth = "100%";
    const captionText = document.createElement("p");
    captionText.textContent =
      masked === true ? caption : caption + ". Screenshot masking unverified.";
    details.append(captionText, image);
  }
}
timed.sort((a, b) => a.t - b.t);
const panels = [...document.querySelectorAll<HTMLElement>(".event-panel")];
const stepElements = [...document.querySelectorAll<HTMLElement>("#steps .step")];
const buttonsBySeq = new Map<number, HTMLElement[]>();
for (const row of timed) {
  const seq = Number(row.element.dataset.seq);
  buttonsBySeq.set(seq, [...(buttonsBySeq.get(seq) ?? []), row.element]);
}
let cursor = 0;
let currentSeq: number | undefined;
function upperBound<T extends { t: number }>(rows: readonly T[], target: number) {
  let low = 0,
    high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid].t <= target) low = mid + 1;
    else high = mid;
  }
  return low;
}
function update() {
  get("recording-start").style.visibility =
    recordingStart === undefined || time >= recordingStart ? "hidden" : "visible";
  scrubber.value = String(time);
  text("time", `${seconds(time)} / ${seconds(duration)}`);
  get("report").dataset.time = String(Math.round(time));
  text("play", playing ? "Pause" : "Play");
  if (unaligned) {
    text("caption", unaligned);
    return;
  }
  text(
    "caption",
    data.steps
      .filter((s) => s.seek <= time && (s.end === null || s.end >= time))
      .map((s) => `${s.actor}: ${s.id}`)
      .join(" · ") || "No step at this time"
  );
  const next = upperBound(timed, time);
  for (let i = Math.min(cursor, next); i < Math.max(cursor, next); i++) {
    const row = timed[i];
    const future = i >= next;
    row.element.hidden = row.panel && future;
    row.element.classList.toggle("future", future);
  }
  cursor = next;
  const current = data.events[upperBound(data.events, time) - 1]?.seq;
  if (current !== currentSeq) {
    for (const button of buttonsBySeq.get(currentSeq!) ?? []) button.classList.remove("current");
    for (const button of buttonsBySeq.get(current!) ?? []) button.classList.add("current");
    currentSeq = current;
  }
  for (const panel of panels) {
    panel.dataset.time = String(Math.round(time));
    const seqs = data[panel.id as "agent" | "network" | "console"];
    panel.querySelector<HTMLElement>(".empty")!.hidden =
      !!seqs.length && eventsBySeq.get(seqs[0])!.t <= time;
  }
  for (const step of stepElements)
    step.classList.toggle(
      "current",
      time >= Number(step.dataset.start) && time <= Number(step.dataset.end)
    );
}
function seek(t: number, resume = false) {
  cancelAnimationFrame(frame);
  playing = resume;
  time = Math.min(duration, Math.max(0, t));
  player?.seek(time, playing);
  update();
  if (playing) {
    last = performance.now();
    frame = requestAnimationFrame(tick);
  }
}
function tick(now: number) {
  time = Math.min(duration, time + (now - last) * rate);
  last = now;
  if (time >= duration) {
    seek(duration);
    return;
  }
  player?.advance(time);
  update();
  frame = requestAnimationFrame(tick);
}
function selectView() {
  player?.destroy();
  const view = replay.views.find((view) => view.index.view === viewSelect.value);
  recordingStart = view?.index.checkpoints
    .flatMap((checkpoint) => {
      const row = view.blocks[checkpoint.snapshot.block]?.find(
        (row) => row.seq === checkpoint.snapshot.seq
      );
      return row ? [runTime(view, row)] : [];
    })
    .sort((a, b) => a - b)[0];
  text(
    "recording-start-text",
    recordingStart === undefined ? "" : `Recording starts at ${seconds(recordingStart)}.`
  );
  get("screen").replaceChildren();
  const available = (replay.manifest?.views ?? []).map((v) => ({
    id: v.view,
    actor: viewTimeline(data.events, v.view).actor,
  }));
  const visible =
    focusView || phone.matches ? available.filter((v) => v.id === viewSelect.value) : available;
  const players: ViewPlayer[] = [],
    surfaces: HTMLElement[] = [];
  for (const row of actorRows(visible)) {
    const group = document.createElement("section");
    group.className = row.length > 1 ? "actor-row actor-row-wide" : "actor-row";
    const heading = document.createElement("h3");
    heading.textContent = row[0].actor ?? "Observers";
    group.append(heading);
    const grid = document.createElement("div");
    grid.className = "view-grid";
    group.append(grid);
    for (const entry of row) {
      const cell = document.createElement("section"),
        label = document.createElement("h4"),
        surface = document.createElement("div");
      cell.className = "view-cell";
      cell.dataset.view = entry.id;
      surface.className = "view-surface";
      label.textContent = entry.id;
      cell.append(label, surface);
      grid.append(cell);
      const recorded = replay.views.find((v) => v.index.view === entry.id);
      if (recorded) {
        try {
          players.push(new ViewPlayer(surface, recorded));
          surfaces.push(surface);
        } catch {
          surface.textContent = "Recording unavailable";
        }
      } else surface.textContent = "Recording unavailable";
    }
    get("screen").append(group);
  }
  player = new ReplayGroup(players, (i) => {
    surfaces[i].textContent = "Recording unavailable";
  });
  player.setSpeed(rate);
  if (!available.length) text("screen", "No session replay available");
  seek(time, playing);
}
get("skip-recording").onclick = () => {
  if (recordingStart !== undefined) seek(recordingStart, playing);
};
get("go-failure").hidden = !firstFailure;
if (firstFailure)
  jumpTo(get<HTMLButtonElement>("go-failure"), () => {
    if (
      firstFailure.failureView &&
      [...viewSelect.options].some((o) => o.value === firstFailure.failureView)
    ) {
      viewSelect.value = firstFailure.failureView;
      selectView();
    }
    seek(firstFailure.failure ?? firstFailure.start);
  });
get("play").onclick = () => seek(time >= duration ? 0 : time, !playing);
scrubber.oninput = () => seek(Number(scrubber.value));
viewSelect.onchange = selectView;
get("focus-view").onclick = () => {
  focusView = !focusView;
  get("focus-view").setAttribute("aria-pressed", String(focusView));
  text("focus-view", focusView ? "Show all views" : "Focus view");
  selectView();
};
phone.addEventListener("change", selectView);
get<HTMLSelectElement>("speed").onchange = () => {
  rate = Number(get<HTMLSelectElement>("speed").value);
  // Keep rrweb and panel clocks at the same rate.
  player?.setSpeed(rate);
  seek(time, playing);
};
// rrweb keeps its rebuilt iframe document open; create it after the host has loaded.
window.addEventListener(
  "load",
  () => {
    selectView();
    seek(unaligned ? 0 : data.initialTime);
  },
  { once: true }
);
window.addEventListener("pagehide", () => {
  cancelAnimationFrame(frame);
  player?.destroy();
  resourceUrls.destroy();
});
