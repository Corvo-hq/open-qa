"use client";
import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Copy, Play } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/ui/components/dialog";
import { Button } from "@/ui/components/button";
import { CopyCommand } from "./copy-command";
import { studioUrl } from "./urls";
import type { Catalog } from "./catalog-types";

export async function sendExecution(project: string, body: object, signal?: AbortSignal) {
  const response = await fetch(`/api/projects/${project}/execution`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  return { response, data };
}
type Review = {
  ticket: string;
  url: string;
  runtime: string;
  budget: Record<string, number> | null;
  recording: unknown;
  policy: string;
  flow: string;
  target: string;
  estimate: string[];
  prompt: string;
};
export function FlowExecution({
  projectId,
  flowId,
  source,
  root,
  enabled,
  targets,
}: {
  projectId: string;
  flowId: string;
  source: string;
  root: string;
  enabled: boolean;
  targets: Catalog["targets"];
}) {
  const router = useRouter();
  const [mode, setMode] = useState<"run" | "copy">();
  const [target, setTarget] = useState(""),
    [review, setReview] = useState<Review>(),
    [accepted, setAccepted] = useState(false),
    [message, setMessage] = useState(""),
    [conflict, setConflict] = useState(""),
    [pending, setPending] = useState(false),
    [expired, setExpired] = useState(false);
  const key = useRef(""),
    busy = useRef(false);
  const protectedTarget = targets.find((t) => t.name === target)?.prodSafeOnly;
  async function submit(start: boolean) {
    if (busy.current || expired) return;
    busy.current = true;
    setPending(true);
    setMessage("");
    setConflict("");
    try {
      const { response, data } = await sendExecution(
        projectId,
        start && review
          ? { action: "start", ticket: review.ticket, key: key.current, accepted }
          : { action: "review", flowId, target }
      );
      if (response.status === 401) {
        setExpired(true);
        setMessage("Session expired. Reopen Studio from the CLI.");
        return;
      }
      if (!response.ok) {
        setMessage(data.error);
        setConflict(data.runId ?? "");
        setReview(undefined);
        return;
      }
      if (start) {
        router.push(studioUrl(projectId, "runs", data.runId));
        return;
      }
      key.current = crypto.randomUUID();
      setAccepted(false);
      setReview(data);
    } catch {
      setMessage("Connection interrupted. Retry this request.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  const opener = useRef<HTMLButtonElement>(null);
  const canRun = mode === "run" && enabled;
  function open(mode: "run" | "copy", button: HTMLButtonElement) {
    opener.current = button;
    setMode(mode);
    setReview(undefined);
    setMessage(expired ? "Session expired. Reopen Studio from the CLI." : "");
    setConflict("");
  }
  return (
    <>
      <Button
        variant="secondary"
        className="min-h-11"
        onClick={(e) => open("copy", e.currentTarget)}
      >
        <Copy /> Copy run command
      </Button>
      <Button className="min-h-11" onClick={(e) => open("run", e.currentTarget)}>
        <Play /> Run
      </Button>
      <Dialog open={Boolean(mode)} onOpenChange={(open) => !open && !pending && setMode(undefined)}>
        <DialogContent
          className="min-w-0 wrap-anywhere"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{mode === "copy" ? "Copy run command" : "Run flow"}</DialogTitle>
            <DialogDescription>
              {mode === "run" && !enabled ? (
                <>
                  To start runs here, reopen Studio with <code>open-qa studio --allow-run</code>.
                </>
              ) : (
                "Choose a test environment."
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            <label>
              Test environment{" "}
              <select
                aria-label="Test environment"
                className="bg-surface-1 min-h-11"
                value={target}
                disabled={pending || expired}
                onChange={(e) => {
                  setTarget(e.target.value);
                  setReview(undefined);
                  setMessage("");
                  setConflict("");
                }}
              >
                <option value="">Choose an environment</option>
                {targets.map((t) => (
                  <option key={t.name} value={t.name}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            {protectedTarget && <p>Protected environments require the CLI.</p>}
            {target && (!canRun || protectedTarget) && (
              <CopyCommand
                args={["open-qa", "run", root + "/" + source, "--root", root, "--target", target]}
              />
            )}
            {canRun && target && !protectedTarget && !review && (
              <Button
                className="min-h-11 w-fit"
                disabled={pending || expired}
                onClick={() => void submit(false)}
              >
                Review run
              </Button>
            )}
            {review && (
              <section className="grid gap-2" aria-label="Run confirmation">
                <h2 className="font-semibold">
                  {review.flow} on {review.target}
                </h2>
                <p>{review.url}</p>
                <p>{review.runtime}</p>
                <p>
                  Budget:{" "}
                  {Object.entries(review.budget ?? {})
                    .map(([k, v]) => v + " " + k)
                    .join(", ") || "No explicit limit"}
                </p>
                <p>
                  Recording:{" "}
                  {Array.isArray(review.recording) && review.recording.length
                    ? review.recording.join(", ")
                    : "None requested"}{" "}
                </p>
                <p>Flow production safety: {review.policy}</p>
                <p>Environment policy: Unprotected</p>
                {review.estimate.map((line) => (
                  <p key={line}>{line}</p>
                ))}
                {review.prompt && (
                  <label>
                    <input
                      type="checkbox"
                      checked={accepted}
                      onChange={(e) => setAccepted(e.target.checked)}
                    />{" "}
                    {review.prompt.replace(/Continue\?.*$/, "")} I accept this estimate for this
                    run.
                  </label>
                )}
                <Button
                  className="min-h-11 w-fit"
                  disabled={pending || expired || Boolean(review.prompt && !accepted)}
                  onClick={() => void submit(true)}
                >
                  Start run
                </Button>
              </section>
            )}
            <div role="status">
              {message}{" "}
              {conflict && (
                <Link href={studioUrl(projectId, "runs", conflict)}>Open active run</Link>
              )}
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
