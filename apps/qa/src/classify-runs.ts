import { gitEnvironment } from "./git-environment";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  classifyFailure,
  type ProjectClassificationRegistry,
  readExecutionSnapshot,
  type ClassificationStore,
  type Classifier,
  type FlowResult,
  type RunStore,
  type RunHistory,
  type SecretRedactor,
} from "@corvo/qa-engine";
import type { Classification, ReviewerResult, Usage } from "@corvo/qa-engine/protocol";
import { addClassifierUsage, roleUsage } from "./attempt-audit";
import { scopedClassificationDiff } from "./classification-diff";
const execute = promisify(execFile);

/** Git access is confined to the classifier adapter, never an actor or reviewer. */
export async function lastPassedDiff(options: {
  root: string;
  runs: RunHistory;
  flow: string;
  target: string;
  revision?: string;
  modelKeys?: readonly string[];
  sourceFiles?: readonly string[];
  redactor: SecretRedactor;
  onUnavailable?: (reason: string) => void;
}): Promise<string | null> {
  const unavailable = (reason: string): null => {
    options.onUnavailable?.(reason);
    return null;
  };
  try {
    if (!options.sourceFiles?.length)
      return unavailable("No trusted classifier.sourceFiles configured");
    const current = (
      await execute("git", ["rev-parse", "HEAD"], {
        cwd: options.root,
        env: gitEnvironment(options.modelKeys),
        timeout: 3000,
      })
    ).stdout.trim();
    if (!/^[a-f0-9]{40,64}$/.test(current) || (options.revision && current !== options.revision))
      return unavailable("Checkout HEAD does not match the declared target revision");
    if (
      (
        await execute("git", ["status", "--porcelain"], {
          cwd: options.root,
          env: gitEnvironment(options.modelKeys),
          timeout: 3000,
        })
      ).stdout.trim()
    )
      return unavailable("Checkout is dirty; classification requires committed source files");
    const baseline = (await options.runs.listRuns(1000)).find((run) => {
      const snapshot = readExecutionSnapshot(run.run.metadata?.executionSnapshot);
      return (
        run.run.flow === options.flow &&
        run.result?.verdict === "passed" &&
        snapshot.status === "recorded" &&
        snapshot.snapshot.target.origin === new URL(options.target).origin
      );
    });
    const snapshot = readExecutionSnapshot(baseline?.run.metadata?.executionSnapshot);
    if (snapshot.status !== "recorded")
      return unavailable(
        "No passed baseline with a recorded snapshot for this flow and target origin in run history"
      );
    const targetRevision =
      snapshot.snapshot.schemaVersion !== 1 ? snapshot.snapshot.target.revision : undefined;
    if (!targetRevision && snapshot.snapshot.versions.dirty !== false)
      return unavailable(
        "Passed baseline has no verified target revision or clean checkout commit"
      );
    const commit = targetRevision ?? snapshot.snapshot.versions.commit;
    if (!commit || !/^[a-f0-9]{40,64}$/.test(commit))
      return unavailable("Passed baseline has no immutable Git revision");
    const diff = await scopedClassificationDiff({ ...options, baseline: commit, current });
    return (
      diff ??
      unavailable(
        "Source diff is empty, unsafe, oversized or unavailable; check sourceFiles and both Git revisions"
      )
    );
  } catch {
    return unavailable(
      "Git or run history unavailable; verify checkout and persistent history access"
    );
  }
}

type AttemptEvidence = {
  started: boolean;
  reviews: ReviewerResult[];
  incomplete: boolean;
  revision: string | null;
};
export class ClassifyingRuns {
  readonly store: RunStore;
  private readonly attempts = new Map<string, AttemptEvidence>();
  constructor(
    private readonly options: {
      store: RunStore;
      classifications: ClassificationStore;
      classifier: Classifier;
      classifierForAttempt?: (id: string, classifier: Classifier) => Classifier;
      scope?: ProjectClassificationRegistry;
      redactor: SecretRedactor;
      diff: (flow: string) => Promise<string | null | { gitDiff: string | null; reason: string }>;
      targetRevision?: () => Promise<string | null>;
      onClassified?: (
        runId: string,
        classification: Classification,
        verdict: "failed" | "error",
        errorReason?: "budget"
      ) => Promise<void>;
    }
  ) {
    this.store = {
      createRun: async (run) => {
        await options.store.createRun(run);
        let revision: string | null = null;
        try {
          revision = (await options.targetRevision?.()) ?? null;
        } catch {
          /* Unverified revisions cannot establish flakiness. */
        }
        this.attempts.set(run.id, { started: false, reviews: [], incomplete: false, revision });
      },
      appendEvents: async (id, events) => {
        await options.store.appendEvents(id, events);
        const evidence = this.attempts.get(id);
        if (!evidence) return;
        for (const event of events) {
          if (event.by === "conductor" && event.kind === "run_phase" && event.phase === "running")
            evidence.started = true;
          if (event.by === "conductor" && event.kind === "reviewer_result") {
            if (evidence.reviews.length < 128) evidence.reviews.push(event.result);
            else evidence.incomplete = true;
          }
        }
      },
      finishRun: (id, result) => options.store.finishRun(id, result),
    };
  }
  async finish(flow: string, result: FlowResult, signal?: AbortSignal) {
    try {
      let diff: Awaited<ReturnType<typeof this.options.diff>> | undefined;
      for (const [index, run] of result.runs.entries()) {
        if (run.verdict !== "failed" && run.verdict !== "error") continue;
        const evidence = this.attempts.get(run.runId);
        const retry = result.runs[index + 1];
        const retryEvidence = retry && this.attempts.get(retry.runId);
        const context = {
          verdict: run.verdict,
          errorReason: run.errorReason,
          infrastructureFailure: !!run.infrastructureFailure || !evidence?.started,
          sameVersionRetryPassed: !!(
            retry?.retryOf === run.runId &&
            retry.verdict === "passed" &&
            evidence?.revision &&
            evidence.revision === retryEvidence?.revision
          ),
          reviews: evidence?.incomplete ? [] : (evidence?.reviews ?? []),
          gitDiff: null as string | null,
          failure: JSON.stringify({ reason: run.reason, reviews: evidence?.reviews }),
        };
        const samples: Usage[] = [];
        const onUsage = (usage: Usage) => samples.push(this.options.redactor.json(usage));
        const classifier =
          this.options.classifierForAttempt?.(run.runId, this.options.classifier) ??
          this.options.classifier;
        let classification = await classifyFailure(
          context,
          classifier,
          signal,
          this.options.scope,
          onUsage
        );
        if (classification.source === "fallback") {
          if (diff === undefined) diff = await this.options.diff(flow);
          classification = await classifyFailure(
            {
              ...context,
              gitDiff: typeof diff === "object" && diff !== null ? diff.gitDiff : diff,
              ...(typeof diff === "object" &&
                diff !== null && { gitDiffUnavailableReason: diff.reason }),
            },
            classifier,
            signal,
            this.options.scope,
            onUsage
          );
        }
        const { reason, cause, rawPrediction, classifierVersion } = classification;
        classification = {
          ...classification,
          reason: this.options.redactor.text(reason).slice(0, 8000),
          ...(cause && { cause: this.options.redactor.text(cause).slice(0, 2000) }),
          ...(classifierVersion && {
            classifierVersion: this.options.redactor.text(classifierVersion).slice(0, 200),
          }),
          ...(rawPrediction && {
            rawPrediction: {
              ...rawPrediction,
              category:
                rawPrediction.category === null
                  ? null
                  : this.options.redactor.text(rawPrediction.category),
              reason: this.options.redactor.text(rawPrediction.reason).slice(0, 8000),
              ...(rawPrediction.modelVersion && {
                modelVersion: this.options.redactor.text(rawPrediction.modelVersion).slice(0, 200),
              }),
              ...(rawPrediction.cause && {
                cause: this.options.redactor.text(rawPrediction.cause).slice(0, 2000),
              }),
            },
          }),
        };
        if (samples.length) {
          await this.options.store.recordClassifierUsage?.(run.runId, samples);
          run.usage = addClassifierUsage(
            run.usage,
            samples.map((sample) => roleUsage("classifier", sample))
          );
        }
        await this.options.classifications.saveClassification(run.runId, classification);
        const effective = await this.options.classifications.getClassification(run.runId);
        if (effective?.classification?.source !== "human") {
          try {
            await this.options.onClassified?.(
              run.runId,
              classification,
              run.verdict,
              run.errorReason
            );
          } catch {
            console.warn("Classification notification failed; the classification is saved");
          }
        }
      }
    } finally {
      this.attempts.clear();
    }
  }
}
