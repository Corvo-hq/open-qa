import { expect, it, vi } from "vitest";
import { readSaved } from "./runs-cache";

it("restores the exploration status from saved run-list sources", () => {
  const row = {
    id: "run-1",
    flow: "Help",
    startedAt: 1,
    timeZone: "UTC",
    target: null,
    duration: 2,
    usage: null,
    status: { sources: { verdict: null, exploration: "steps" } },
  };
  const saved = {
    y: 0,
    focus: { id: "", href: null, name: null },
    snapshot: {
      capturedAt: new Date(1).toISOString(),
      pages: 1,
      data: {
        rows: [row],
        since: null,
        nextCursor: null,
        skipped: 0,
        flows: [],
        targets: [],
        timeZone: "UTC",
        timeZoneFallback: false,
      },
    },
  };
  vi.stubGlobal("sessionStorage", { getItem: () => JSON.stringify([["explore-fixture", saved]]) });
  try {
    expect(readSaved("explore-fixture")?.snapshot.data.rows[0]?.status.status).toBe("explored");
  } finally {
    vi.unstubAllGlobals();
  }
});
