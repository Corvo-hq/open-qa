import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { expect, it } from "vitest";
import { ExploreFindings } from "./explore-findings";
it("links each finding to its view and millisecond replay position", () => {
  const markup = renderToStaticMarkup(
    createElement(ExploreFindings, {
      projectId: "fixture",
      runId: "explore",
      result: {
        stop: "time",
        findings: [
          {
            view: "page",
            hasShot: true,
            replay: { from: 4200, to: 4750 },
            seq: 8,
            title: "Schedule unavailable",
            category: "functional",
            severity: "medium",
            reproductionSteps: ["Click schedule"],
            expected: "Schedule appears",
            description: "Nothing happens",
          },
        ],
      },
    })
  );
  expect(markup).toContain('href="/projects/fixture/runs/explore?t=4200&amp;view=page"');
  expect(markup).toContain("Schedule unavailable");
  expect(markup).toContain("Click schedule");
  expect(markup).toContain('src="/api/projects/fixture/runs/explore/shot?seq=8&amp;side=after"');
});
