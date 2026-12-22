"use client";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, Copy, Images } from "lucide-react";
import { actionMoment, type ReplayAction } from "@corvo/qa-replay";
import { Button } from "@/ui/components/button";
import { FindingActions } from "./finding-actions";
import { timeLabel } from "./run-time";
import type { RunDetail } from "./run-types";

type Step = RunDetail["steps"][number];

export function readableStepText(text: string) {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  });
}

function StepDetails({ step }: { step: Step }) {
  const instruction = step.instruction ?? "Instruction unavailable";
  const checks = step.checks?.map((check) => "Verify: " + check) ?? [];
  const lines = [step.name, instruction, ...checks];
  if (step.reason) lines.push(step.reason);
  const raw = lines.join("\n");
  const [copy, setCopy] = useState<"copied" | "unavailable" | null>(null);
  const rawText = useRef<HTMLTextAreaElement>(null);
  return (
    <details className="group/details min-w-0 px-2 pb-1">
      <summary className="text-caption text-fg-2 hover:text-fg flex min-h-9 cursor-pointer list-none items-center gap-1 px-1 [&::-webkit-details-marker]:hidden">
        <ChevronDown className="size-3 -rotate-90 group-open/details:rotate-0" aria-hidden="true" />
        Step details
      </summary>
      <div className="border-hairline text-small min-w-0 space-y-2 border-t px-1 pt-2">
        {lines.map((line, i) => (
          <p key={i} className="wrap-anywhere whitespace-pre-wrap">
            {readableStepText(line)}
          </p>
        ))}
        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant="ghost"
            className="min-h-10"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(raw);
                setCopy("copied");
              } catch {
                setCopy("unavailable");
              }
            }}
          >
            <Copy aria-hidden="true" />
            Copy step details
          </Button>
          <span role="status" className="text-caption text-fg-2">
            {copy === "copied" && "Copied"}
            {copy === "unavailable" && "Select and copy the original text below."}
          </span>
        </div>
        {copy === "unavailable" && (
          <textarea
            ref={rawText}
            className="border-hairline bg-canvas w-full rounded-md border p-2"
            value={raw}
            rows={4}
            readOnly
            aria-label="Original step details"
            onFocus={() => rawText.current?.select()}
          />
        )}
      </div>
    </details>
  );
}

function StepActions({
  actions,
  aligned,
  activeAction,
  seekAction,
  showEvidence,
}: {
  actions: readonly ReplayAction[];
  aligned: boolean;
  activeAction: number | null;
  seekAction: (action: ReplayAction) => void;
  showEvidence: (action: ReplayAction) => void;
}) {
  if (!actions.length) return null;
  return (
    <ol aria-label="Actions in this step" className="border-hairline mx-2 mb-1 border-t pt-1">
      {actions.slice(0, 100).map((action) => (
        <li key={action.seq} className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            className="enabled:hover:bg-surface-3 aria-[current=true]:bg-surface-3 text-small flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left md:min-h-9"
            aria-current={action.seq === activeAction ? "true" : undefined}
            disabled={!aligned}
            onClick={() => seekAction(action)}
          >
            <span className="text-caption text-fg-2 tabular-nums">
              {timeLabel(actionMoment(action))}
            </span>
            <span className="min-w-0 truncate">{action.label}</span>
            {action.name && (
              <span className="text-caption text-fg-2 min-w-0 truncate">{action.name}</span>
            )}
          </button>
          {(action.before || action.after) && (
            <button
              type="button"
              className="hover:bg-surface-3 text-fg-2 inline-flex size-11 shrink-0 items-center justify-center rounded-md md:size-9"
              aria-label={`Before and after: ${action.label}`}
              title="Compare before and after"
              onClick={() => showEvidence(action)}
            >
              <Images className="size-4" aria-hidden="true" />
            </button>
          )}
        </li>
      ))}
    </ol>
  );
}

export function RunStepsPanel({
  base,
  data,
  currentIndex,
  noStep,
  playing,
  seekStep,
  actions = [],
  activeAction = null,
  seekAction = () => {},
  showEvidence = () => {},
}: {
  base: string;
  data: RunDetail;
  currentIndex: number;
  /** Shown when the actor on screen has no step at this time. */
  noStep: string;
  playing: boolean;
  seekStep: (step: Step) => void;
  actions?: readonly ReplayAction[];
  activeAction?: number | null;
  seekAction?: (action: ReplayAction) => void;
  showEvidence?: (action: ReplayAction) => void;
}) {
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const panel = list.current;
    const item = panel?.children[currentIndex];
    if (!playing || !panel || !item) return;
    const bounds = panel.getBoundingClientRect(),
      row = item.getBoundingClientRect();
    if (row.top < bounds.top || row.height > bounds.height) panel.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom) panel.scrollTop += row.bottom - bounds.bottom;
  }, [currentIndex, playing]);

  const aligned = data.clock.basis === "run";
  const current = data.steps[currentIndex];
  const previous = data.steps[currentIndex - 1];
  const next = data.steps[currentIndex + 1];
  return (
    <aside
      aria-label="Run steps"
      className="border-hairline bg-surface-1 min-w-0 rounded-lg border"
    >
      <details open className="group/case border-hairline border-b">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 [&::-webkit-details-marker]:hidden">
          <h2 className="text-body font-semibold">Test case</h2>
          <ChevronDown className="size-4 group-open/case:rotate-180" aria-hidden="true" />
        </summary>
        <div className="text-small min-w-0 space-y-2 px-3 pb-3">
          <p className="text-caption text-fg-2 flex min-w-0 gap-2">
            <code className="truncate" title={data.title}>
              {data.title}
            </code>
            <span>{data.testCase?.revision ?? "Definition unavailable"}</span>
          </p>
          {data.testCase && (
            <>
              <h3 className="text-small wrap-anywhere font-medium">{data.testCase.name}</h3>
              <p className="wrap-anywhere">{data.testCase.story}</p>
            </>
          )}
          <dl className="grid gap-1.5">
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
                {(data.testCase?.actors ?? [...new Set(data.steps.map((step) => step.actor))]).join(
                  ", "
                ) || "Not recorded"}
              </dd>
            </div>
          </dl>
        </div>
      </details>
      <section
        aria-labelledby="current-step-title"
        className="border-hairline space-y-1 border-b px-3 py-2"
      >
        <div className="flex items-baseline justify-between gap-2">
          <h2 id="current-step-title" className="text-body font-semibold">
            {aligned ? "Current step" : "Selected step"}
          </h2>
          {current && (
            <span className="text-caption text-fg-2 shrink-0 tabular-nums">
              {currentIndex + 1} of {data.steps.length}
            </span>
          )}
        </div>
        <p className="text-small truncate" title={current && readableStepText(current.name)}>
          {current ? readableStepText(current.name) : aligned ? noStep : "None"}
        </p>
        {!aligned && (
          <p className="text-small text-fg-2">
            Step times count from the start of the run, not of the recording, so steps do not move
            the player.
          </p>
        )}
        <div className="grid grid-cols-2 gap-2">
          <Button
            variant="secondary"
            className="min-h-11 px-2"
            disabled={!aligned || !previous}
            onClick={() => previous && seekStep(previous)}
          >
            Previous step
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-2"
            disabled={!aligned || !next}
            onClick={() => next && seekStep(next)}
          >
            Next step
          </Button>
        </div>
      </section>
      {data.findings?.map((finding) => (
        <div key={finding.index} className="border-hairline border-b px-2 py-2">
          <p className="text-small">
            Finding {finding.index}. {finding.description}
          </p>
          <FindingActions base={base} selection={{ finding: finding.index }} />
        </div>
      ))}
      <section aria-labelledby="steps-title" className="min-w-0 px-1 pb-1">
        <h2 id="steps-title" className="text-body px-2 py-2 font-semibold">
          Steps
        </h2>
        {!data.steps.length && <p className="text-small text-fg-2 px-2 pb-2">No steps recorded.</p>}
        <ol ref={list} className="max-h-[60svh] space-y-1 overflow-y-auto overscroll-contain p-1">
          {data.steps.map((step, i) => (
            <li
              key={step.actor + "/" + step.id}
              className="border-hairline min-w-0 rounded-md border"
            >
              <button
                className="hover:bg-surface-2 aria-[current=step]:bg-surface-2 aria-[current=step]:border-fg-2 aria-expanded:bg-surface-2 aria-expanded:border-fg-2 flex min-h-11 w-full min-w-0 flex-col gap-0.5 rounded-md border border-transparent px-2 py-1.5 text-left"
                onClick={() => seekStep(step)}
                aria-current={aligned && i === currentIndex ? "step" : undefined}
                aria-expanded={aligned ? undefined : i === currentIndex}
              >
                <span className="text-small flex w-full items-baseline gap-2 font-medium">
                  <span className="text-fg-2 tabular-nums">{i + 1}.</span>
                  <span className="min-w-0 flex-1 truncate">{readableStepText(step.name)}</span>
                  <span className="text-caption tabular-nums">{timeLabel(step.seek)}</span>
                </span>
                <span className="text-small w-full truncate">
                  {readableStepText(step.instruction ?? "Instruction unavailable")}
                </span>
                <span className="text-caption text-fg-2 w-full truncate">
                  {step.checks?.length
                    ? "Verify: " + readableStepText(step.checks[0])
                    : "No assertion recorded"}
                </span>
                <span className="text-caption text-fg-2 flex w-full min-w-0 gap-2">
                  <span className="min-w-0 truncate">{step.actor}</span>
                  <span>{step.status}</span>
                  {step.reason && (
                    <span className="min-w-0 truncate">{readableStepText(step.reason)}</span>
                  )}
                </span>
              </button>
              {i === currentIndex && (
                <StepActions
                  aligned={aligned}
                  actions={actions.filter(
                    (a) => a.step === step.id && (!a.actor || a.actor === step.actor)
                  )}
                  activeAction={activeAction}
                  seekAction={seekAction}
                  showEvidence={showEvidence}
                />
              )}
              <StepDetails step={step} />
              {(step.status === "failed" || step.judgeFailed) && (
                <FindingActions base={base} selection={{ step: step.id, actor: step.actor }} />
              )}
            </li>
          ))}
        </ol>
      </section>
    </aside>
  );
}
