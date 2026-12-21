import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  targetAllowsUrl,
  type DraftInput,
  type QaConfig,
  type StageClient,
} from "@corvo/qa-engine";
import { LocalHostExecutor } from "./local-host-executor";
import { HttpStageClient } from "./http-stage-client";
import type { DraftScreenshot } from "./draft-api";
type Target = NonNullable<QaConfig["targets"]>[string];
/** Only links declared in qa.md are candidates; issue URLs cannot expand browser access. */
export function selectDraftPages(input: DraftInput, target: Target): string[] {
  if (target.prodSafeOnly) return [];
  const terms = new Set(
    `${input.issue.title} ${input.issue.body}`.toLowerCase().split(/[^\p{L}\p{N}]+/u)
  );
  const pages: string[] = [];
  for (const match of input.qaMarkdown.matchAll(
    /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]*)\)/g
  )) {
    const words = match[1]!
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length >= 2);
    if (!words.some((word) => terms.has(word))) continue;
    let url: URL;
    try {
      url = new URL(match[2]!, target.url);
    } catch {
      continue;
    }
    if (
      url.origin !== new URL(target.url).origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !targetAllowsUrl(target, url.href)
    )
      continue;
    if (!pages.includes(url.href)) pages.push(url.href);
    if (pages.length === 3) break;
  }
  return pages;
}
type StageFactory = (
  target: Target,
  signal: AbortSignal
) => Promise<{
  stage: Pick<StageClient, "openView" | "closeView" | "captureEvidence">;
  close(): Promise<void>;
}>;
const localStage: StageFactory = async (target, signal) => {
  const cache = join(homedir(), ".cache/open-qa/draft");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const executor = new LocalHostExecutor({
    tempPrefix: join(cache, "draft-stage-"),
    page: {
      target: "dev",
      allowedOrigins: [new URL(target.url).origin],
      targetOrigin: new URL(target.url).origin,
      sensitiveSelectors: target.sensitiveSelectors,
      permissions: { draft: ["page"] },
    },
  });
  const handle = await executor.provision(
    {
      runId: `draft-${randomUUID()}`,
      placement: "local-host",
      actors: ["draft"],
      views: [{ surface: "web" }],
    },
    signal
  );
  return { stage: new HttpStageClient(handle), close: () => handle.asyncDispose() };
};
export async function captureDraftPages(
  input: DraftInput,
  target: Target,
  signal: AbortSignal,
  create: StageFactory = localStage
): Promise<DraftScreenshot[]> {
  const pages = selectDraftPages(input, target);
  if (!pages.length) return [];
  const { stage, close } = await create(target, signal);
  try {
    const screenshots: DraftScreenshot[] = [];
    for (const url of pages) {
      signal.throwIfAborted();
      await stage.openView({ actor: "draft", view: "page", type: "page", url }, signal);
      const evidence = await stage.captureEvidence?.(
        { actor: "draft", step: "draft", screenshots: true, phase: "before" },
        signal
      );
      const shot = evidence?.screenshots?.find((item) => item.view === "page");
      const image = shot?.image;
      if (image)
        screenshots.push({
          url,
          shotMasked: shot?.shotMasked === true,
          image: { data: image.data, mimeType: image.mimeType },
        });
      await stage.closeView({ view: "page" }, signal);
    }
    return screenshots;
  } finally {
    await close();
  }
}
