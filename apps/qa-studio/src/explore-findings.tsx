import { Shot } from "./run-heals";
import { studioUrl } from "./urls";
import type { RunDetail } from "./run-types";
import { timeLabel } from "./run-time";

const stopped = {
  usd: "The dollar budget was reached.",
  completed: "The agent finished the charter.",
  steps: "The tool-call budget was reached.",
  time: "The time budget was reached.",
  canceled: "Exploration was canceled.",
  error: "Exploration ended with an error.",
} as const;

export function ExploreFindings({
  result,
  projectId,
  runId,
}: {
  result: NonNullable<RunDetail["exploration"]>;
  projectId: string;
  runId: string;
}) {
  return (
    <section aria-label="Exploration findings" className="space-y-3">
      <h2 className="text-body font-semibold">Findings ({result.findings.length})</h2>
      <p className="text-small text-muted-foreground">{stopped[result.stop]}</p>
      {result.findings.map((f) => (
        <article className="space-y-2 border-t py-3" key={f.seq}>
          <h3 className="font-medium">{f.title}</h3>
          <p>
            {f.severity} severity {f.category} issue
          </p>
          <ol className="list-decimal pl-6">
            {f.reproductionSteps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
          <p>Expected: {f.expected}</p>
          <p>Actual: {f.description}</p>
          {f.hasShot && (
            <Shot
              src={`/api/projects/${projectId}/runs/${runId}/shot?seq=${f.seq}&side=after`}
              recorded
              label="Finding screenshot"
              masked={f.shotMasked}
            />
          )}
          <a
            className="inline-flex min-h-11 items-center underline"
            href={studioUrl(projectId, "runs", runId, { t: f.replay.from, view: f.view })}
          >
            Replay at {timeLabel(f.replay.from, true)}
          </a>
        </article>
      ))}
    </section>
  );
}
