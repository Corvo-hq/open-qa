"use client";
import { CopyCommand } from "./copy-command";
import type { ReactNode } from "react";
import { Check, CircleHelp, CircleX } from "lucide-react";
import { CHECKS, type CheckId } from "@corvo/qa-inspect/diagnostics";
import { PageHeader } from "@/ui/kit/page-header";
import { StatusPill } from "@/ui/kit/status-pill";
import { SectionLayout } from "@/ui/shell/section-layout";
import { formatZoned } from "@/ui/lib/format-time";
import { ReadBoundary } from "./read-boundary";
import { Choice, EffectiveSettings } from "./catalog-controls";
import { settingsItems } from "./settings-nav";
import type { ReadResult } from "./port";
import type { Configuration } from "./catalog-types";
import type { Diagnostics } from "./diagnostics-types";

const presenceLabels = {
  set: "Configured",
  missing: "Missing at last check",
  unknown: "Not checked",
};
function CheckedTime({
  value,
  timeZone,
  referenceTime,
}: {
  value: string;
  timeZone: string;
  referenceTime: string;
}) {
  return (
    <time dateTime={value}>{formatZoned(value, { timeZone, now: new Date(referenceTime) })}</time>
  );
}
function CheckStatus({ status }: { status: "passed" | "failed" | "not_checked" }) {
  return (
    <StatusPill
      label={status === "passed" ? "Passed" : status === "failed" ? "Failed" : "Not checked"}
      icon={status === "passed" ? Check : status === "failed" ? CircleX : CircleHelp}
      tone={status === "failed" ? "danger" : "neutral"}
    />
  );
}
export function DiagnosticsPage({
  projectId,
  section,
  result,
  configuration,
  target,
  onTarget,
  onRetry,
  pending,
  action,
}: {
  projectId: string;
  section: "environment" | "runtime";
  result: ReadResult<Diagnostics>;
  configuration: ReadResult<Configuration>;
  target: string;
  onTarget: (target: string) => void;
  onRetry: () => void;
  pending: boolean;
  action?: ReactNode;
}) {
  const title = section === "environment" ? "Secrets & environment variables" : "Runtime & stage";
  const readable: ReadResult<Diagnostics> =
    result.kind === "success" &&
    (result.data.state === "unavailable" || result.data.state === "unsupported")
      ? { ...result, kind: "error", code: "unavailable" }
      : result;
  return (
    <>
      <PageHeader title={title} status="Local, read only" actions={action} />
      <SectionLayout label="Settings pages" items={settingsItems(projectId, section)}>
        {section === "runtime" && (
          <section className="mb-8" aria-labelledby="configured-heading">
            <h2 id="configured-heading" className="text-title-s mb-2 font-semibold">
              Configured defaults
            </h2>
            <ReadBoundary
              result={configuration}
              label="configured defaults"
              pending={pending}
              onRetry={onRetry}
            >
              {(config) => (
                <>
                  <EffectiveSettings
                    settings={[
                      {
                        label: "Runtime",
                        value: "Claude Code",
                        source: "CLI default; a run can override this with --runtime",
                      },
                      { label: "Model access", value: "Subscription login", source: "CLI default" },
                      { label: "Stage provider", value: "Local host", source: "CLI default" },
                      {
                        label: "Recording",
                        value:
                          config.settings.find((item) => item.label === "Record")?.value ?? "None",
                        source:
                          config.settings.find((item) => item.label === "Record")?.source ??
                          "Schema default; a flow can override this",
                      },
                    ]}
                  />
                  <p className="text-small text-fg-2 mt-3">
                    Actual runtime and capabilities belong to each recorded run.
                  </p>
                </>
              )}
            </ReadBoundary>
          </section>
        )}
        <ReadBoundary
          result={readable}
          label="saved diagnostics"
          failureDetail="Check config.yaml and doctor-summary.json in the repository. Linked files are not followed."
          onRetry={onRetry}
          pending={pending}
        >
          {(data, capturedAt) => (
            <SavedDiagnostics
              data={data}
              referenceTime={capturedAt}
              section={section}
              configuration={configuration}
              target={target}
              onTarget={onTarget}
            />
          )}
        </ReadBoundary>
      </SectionLayout>
    </>
  );
}
function SavedDiagnostics({
  data,
  referenceTime,
  section,
  configuration,
  target,
  onTarget,
}: {
  data: Diagnostics;
  referenceTime: string;
  section: "environment" | "runtime";
  configuration: ReadResult<Configuration>;
  target: string;
  onTarget: (target: string) => void;
}) {
  const available = data.summary;
  const targets = [
    ...new Set([
      ...(configuration.kind === "success"
        ? configuration.data.targets.map((item) => item.name)
        : []),
      ...(available ? [available.target] : []),
    ]),
  ];
  const selected = targets.includes(target) ? target : available?.target || targets[0] || "local";
  const summary = available?.target === selected ? available : null;
  const presence = data.presence;
  return (
    <>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 max-w-full md:w-56">
          <Choice
            label="Target"
            value={selected}
            options={targets.length ? targets : ["local"]}
            all="Select target"
            onChange={onTarget}
          />
        </div>
        <p className="text-small text-fg-2">Source: saved local CLI diagnostics</p>
      </div>
      {summary ? (
        <div className="border-hairline text-small text-fg-2 mb-6 border-b pb-5 wrap-anywhere">
          <p>
            Captured{" "}
            <CheckedTime
              value={summary.capturedAt}
              timeZone={summary.timeZone}
              referenceTime={referenceTime}
            />
          </p>
          <p className="mt-1">Saved observations. These checks do not describe current health.</p>
        </div>
      ) : (
        <div className="border-hairline mb-6 border-b pb-5">
          <h2 className="text-title-s font-semibold">No saved diagnostics for this target.</h2>
          <p className="text-small text-fg-2 mt-2">
            Save a doctor report for this environment to see which credentials were present at check
            time.
          </p>
        </div>
      )}
      {summary &&
        (section === "environment" ? (
          <section aria-labelledby="presence-heading">
            <h2 id="presence-heading" className="text-title-s mb-2 font-semibold">
              Configuration presence
            </h2>
            <p className="text-small text-fg-2 mb-3">
              Source scope: private local account configuration at the last explicit check. Presence
              does not establish connectivity or authorization.
            </p>
            <dl className="divide-hairline divide-y">
              {presence.map((item) => (
                <div key={item.key} className="grid gap-2 py-4 lg:grid-cols-[minmax(0,1fr)_120px]">
                  <dt className="text-body min-w-0 font-mono wrap-anywhere">{item.key}</dt>
                  <dd className="text-small text-fg-2">{presenceLabels[item.state]}</dd>
                </div>
              ))}
            </dl>
          </section>
        ) : (
          <section aria-labelledby="supported-heading">
            <h2 id="supported-heading" className="text-title-s mb-2 font-semibold">
              Supported by the checked CLI
            </h2>
            <EffectiveSettings
              settings={
                summary
                  ? [
                      {
                        label: "Runtimes",
                        value: summary.supported.runtimes
                          .map((runtime) => (runtime === "claude-code" ? "Claude Code" : "Codex"))
                          .join(", "),
                        source:
                          "Implementation capabilities reported by the saved CLI; installation and login are separate checks",
                      },
                      {
                        label: "Model access",
                        value: "Subscription login",
                        source: "Saved CLI capabilities",
                      },
                      {
                        label: "Stage provider",
                        value: "Local host",
                        source: "Saved CLI capabilities",
                      },
                      {
                        label: "Views",
                        value: "Browser, Telegram, Discord, email",
                        source: "Saved CLI capabilities",
                      },
                      { label: "Recording", value: "rrweb", source: "Saved CLI capabilities" },
                      {
                        label: "Desktop",
                        value: "Not supported here",
                        source: "Saved CLI capabilities",
                      },
                    ]
                  : [
                      {
                        label: "Capabilities",
                        value: "Not recorded",
                        source: "No CLI capability summary for this target",
                      },
                    ]
              }
            />
          </section>
        ))}
      {summary && (
        <section
          className="border-hairline mt-8 border-t pt-6"
          aria-labelledby="diagnostics-heading"
        >
          <h2 id="diagnostics-heading" className="text-title-s mb-2 font-semibold">
            Last diagnostic results
          </h2>
          <p className="text-small text-fg-2 mb-3">
            Doctor checks Claude Code installation and login. Codex installation and login are Not
            checked.
          </p>
          <dl className="divide-hairline divide-y">
            {(Object.keys(CHECKS) as CheckId[]).map((id) => {
              const check = summary?.checks.find((item) => item.id === id);
              return (
                <div
                  key={id}
                  className="grid gap-2 py-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
                >
                  <dt className="text-body">{CHECKS[id].label}</dt>
                  <dd className="min-w-0">
                    <CheckStatus status={check?.status ?? "not_checked"} />
                    {check?.checkedAt && (
                      <p className="text-caption text-fg-3 mt-1 wrap-anywhere">
                        <CheckedTime
                          value={check.checkedAt}
                          timeZone={summary!.timeZone}
                          referenceTime={referenceTime}
                        />
                      </p>
                    )}
                    {check?.status === "failed" && (
                      <p className="text-small text-fg-2 mt-2">{CHECKS[id].remedy}</p>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
        </section>
      )}
      <p className="text-small text-fg-2 border-hairline mt-6 border-t pt-4">
        Refresh rereads the saved report. To check this environment again, run the command below.
      </p>
      <CopyCommand
        args={["pnpm", "qa", "doctor", "--save", "--root", data.qaRoot, "--target", selected]}
      />
    </>
  );
}
