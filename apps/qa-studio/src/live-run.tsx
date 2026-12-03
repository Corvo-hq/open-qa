"use client";
import { useEffect, useState } from "react";
import { Button } from "@/ui/components/button";
import { sendExecution } from "./flow-execution";

export function LiveRun({
  projectId,
  id,
  refresh,
  onLive,
}: {
  projectId: string;
  id: string;
  refresh: () => void;
  onLive: (id: string | null) => void;
}) {
  const [state, setState] = useState("Connecting"),
    [owner, setOwner] = useState(""),
    [notice, setNotice] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let cursor = 0,
      failures = 0,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const signal = controller.signal;
        let phase = "";
        let reason: string | undefined;
        if (/^run_[a-f0-9-]{36}$/.test(id)) {
          const { response, data } = await sendExecution(
            projectId,
            { action: "status", runId: id },
            signal
          );
          if (response.status === 401) {
            onLive(null);
            setState("Session expired. Reopen Studio from the CLI.");
            setOwner("");
            return;
          }
          if (!response.ok && response.status !== 404) throw new Error();
          phase = response.ok ? data.state : "";
          reason = data.reason;
          setOwner(phase);
          onLive(["starting", "running", "stopping"].includes(phase) ? id : null);
        }
        const stream = await fetch(`/api/projects/${projectId}/runs/${id}/stream`, {
          signal,
          cache: "no-store",
          headers: { "Last-Event-ID": String(cursor) },
        });
        if (stream.status === 401) {
          onLive(null);
          setState("Session expired. Reopen Studio from the CLI.");
          setOwner("");
          return;
        }
        if (!stream.ok) {
          if (["failed", "finished", "interrupted"].includes(phase)) {
            setState(reason ?? "Run ended before results were available.");
            refresh();
            return;
          }
          if (phase === "starting" || phase === "running" || phase === "stopping") {
            setState("Waiting for run results");
            timer = setTimeout(poll, 500);
            return;
          }
          if (stream.status === 404 && !phase) {
            setState("Run results unavailable. Check the run ID or return to Runs.");
            return;
          }
          throw new Error();
        }
        let changed = false,
          finished = false,
          more = false;
        for (const frame of (await stream.text()).trim().split("\n\n")) {
          const fields = Object.fromEntries(
            frame.split("\n").map((line) => {
              const i = line.indexOf(": ");
              return [line.slice(0, i), line.slice(i + 2)];
            })
          );
          const payload = JSON.parse(fields.data),
            seq = Number(fields.id);
          if (payload.runId !== id || !Number.isSafeInteger(seq)) throw new Error();
          if (fields.event === "snapshot") {
            changed = true;
            cursor = seq;
          }
          if (fields.event === "committed" && seq > cursor) {
            changed = true;
            cursor = seq;
          }
          if (fields.event === "state") {
            finished = payload.finished;
            more = payload.more;
          }
        }
        if (changed || finished) refresh();
        if (more) {
          timer = setTimeout(poll, 100);
          return;
        }
        if (finished) {
          onLive(null);
          setState("Finished");
          setOwner("");
          return;
        }
        if (!phase || phase === "interrupted") {
          setState(
            "Not running in this Studio session. The run was interrupted or started elsewhere."
          );
          return;
        }
        if (["finished", "failed"].includes(phase)) {
          setState(reason ?? "Disconnected");
          refresh();
          return;
        }
        setState("Live");
        failures = 0;
        timer = setTimeout(poll, 1500);
      } catch {
        if (controller.signal.aborted) return;
        onLive(null);
        setOwner("");
        failures++;
        setState(failures > 3 ? "Disconnected" : "Reconnecting");
        timer = setTimeout(poll, Math.min(8000, 500 * 2 ** Math.min(4, failures)));
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, projectId, refresh, onLive]);
  async function stop() {
    try {
      const { response, data } = await sendExecution(projectId, { action: "stop", runId: id });
      if (response.ok) setOwner(data.state);
      else
        setNotice(
          response.status === 401
            ? "Session expired. Reopen Studio from the CLI."
            : "Could not stop this run."
        );
    } catch {
      setNotice("Connection interrupted. Check the run before retrying.");
    }
  }
  return (
    <div className="mb-3 flex flex-wrap items-center gap-3">
      <span role="status">
        {state}
        {owner ? " (" + owner + ")" : ""} {notice}
      </span>
      {["running", "starting"].includes(owner) && (
        <Button variant="secondary" className="min-h-11" onClick={() => void stop()}>
          Stop run
        </Button>
      )}
    </div>
  );
}
