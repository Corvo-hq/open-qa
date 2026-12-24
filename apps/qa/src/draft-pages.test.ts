import { expect, it, vi } from "vitest";
import { buildDraftInput, type StageClient } from "@corvo/qa-engine";
import { captureDraftPages, selectDraftPages } from "./draft-pages";
const input = buildDraftInput(
  { number: 1, title: "Workspace settings", body: "## AC\n- Settings can be opened" },
  "## Pages\n- [Settings](/settings)\n- [Billing](/billing)\n- [Settings external](https://evil.test/settings)\n"
);
const target = { url: "http://localhost:3000", allow: ["localhost"] };
it("matches only relevant qa.md page links on the configured origin", () => {
  expect(selectDraftPages(input, target)).toEqual(["http://localhost:3000/settings"]);
  expect(selectDraftPages({ ...input, qaMarkdown: "No page list" }, target)).toEqual([]);
  expect(selectDraftPages(input, { ...target, prodSafeOnly: true })).toEqual([]);
});
it("uses stage screenshots only, drops DOM text, and disposes on failure", async () => {
  const close = vi.fn(async () => {});
  const stage = {
    closeView: vi.fn(async () => ({ view: "page", closed: true })),
    openView: vi.fn(async () => ({ view: "page" })),
    captureEvidence: vi.fn(async () => ({
      views: [{ text: "DOM_SOURCE_SENTINEL" }],
      screenshots: [
        { view: "page", shotMasked: true, image: { data: "aW1hZ2U=", mimeType: "image/jpeg" } },
      ],
    })),
  } as unknown as StageClient;
  const create = vi.fn(async () => ({ stage, close }));
  const result = await captureDraftPages(input, target, AbortSignal.timeout(1000), create);
  expect(result).toHaveLength(1);
  expect(result[0]?.shotMasked).toBe(true);
  expect(JSON.stringify(result)).not.toContain("DOM_SOURCE_SENTINEL");
  expect(close).toHaveBeenCalledOnce();
  vi.mocked(stage.openView).mockRejectedValueOnce(new Error("navigation failed"));
  await expect(captureDraftPages(input, target, AbortSignal.timeout(1000), create)).rejects.toThrow(
    /navigation/
  );
  expect(close).toHaveBeenCalledTimes(2);
});
it("closes each view before opening the next related page", async () => {
  const openView = vi.fn(async () => ({
    actor: "draft",
    view: "page",
    type: "page" as const,
    url: "http://localhost:3000/settings",
  }));
  const closeView = vi.fn(async () => ({ view: "page", closed: true as const }));
  const screenshots = await captureDraftPages(
    { ...input, qaMarkdown: "[Settings](/settings) [Workspace](/workspace)" },
    target,
    AbortSignal.timeout(1000),
    async () => ({
      stage: {
        openView,
        closeView,
        captureEvidence: async () => ({
          views: [],
          screenshots: [
            {
              view: "page",
              phase: "before",
              image: { data: "aW1hZ2U=", mimeType: "image/jpeg", width: 1, height: 1 },
            },
          ],
        }),
      },
      close: async () => {},
    })
  );
  expect(screenshots).toHaveLength(2);
  expect(screenshots.map((shot) => shot.shotMasked)).toEqual([false, false]);
  expect(closeView.mock.invocationCallOrder[0]).toBeLessThan(openView.mock.invocationCallOrder[1]!);
});
it("matches whole words rather than in/up substrings", () => {
  const value = buildDraftInput(
    { number: 1, title: "Nothing about billing or backups", body: "## AC\n- Manage a group" },
    "[In](/login) [Up](/register) [Billing](/billing) [Group](/group)"
  );
  expect(selectDraftPages(value, target)).toEqual([
    "http://localhost:3000/billing",
    "http://localhost:3000/group",
  ]);
});

it("skips malformed matching links and keeps later valid candidates", () => {
  expect(
    selectDraftPages(
      { ...input, qaMarkdown: "[Settings](http://[bad) [Settings](/settings)" },
      target
    )
  ).toEqual(["http://localhost:3000/settings"]);
});
