"use client";
import { useState } from "react";
import type { FindingSelection } from "@corvo/qa-inspect/server";

export function FindingActions({ base, selection }: { base: string; selection: FindingSelection }) {
  const [screenshots, setScreenshots] = useState(false);
  const [error, setError] = useState("");
  const query = new URLSearchParams(
    "finding" in selection
      ? { finding: String(selection.finding) }
      : { step: selection.step, ...(selection.actor && { actor: selection.actor }) }
  );
  if (screenshots) query.set("screenshots", "1");
  return (
    <details className="text-small px-3 py-2">
      <summary className="cursor-pointer">Export draft</summary>
      <label className="flex items-center gap-2 py-2">
        <input
          type="checkbox"
          checked={screenshots}
          onChange={(e) => setScreenshots(e.target.checked)}
        />
        Include local screenshot links (pixels may contain unmasked secrets)
      </label>
      <div className="flex flex-wrap gap-3">
        {(["issue", "flow", "pr"] as const).map((format) => (
          <a
            key={format}
            className="underline"
            href={base + "/draft?" + query + "&format=" + format}
            onClick={async (e) => {
              e.preventDefault();
              setError("");
              try {
                const response = await fetch(e.currentTarget.href);
                if (!response.ok) {
                  setError(
                    response.status === 422
                      ? (await response.json()).error
                      : "Draft unavailable. Check the selected run."
                  );
                  return;
                }
                const url = URL.createObjectURL(await response.blob());
                const link = document.createElement("a");
                link.href = url;
                link.download = format === "flow" ? "regression.flow.yaml" : format + ".md";
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              } catch {
                setError("Draft download failed. Try again.");
              }
            }}
            download
          >
            {{ issue: "Issue Markdown", flow: "Regression flow", pr: "PR description" }[format]}
          </a>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
