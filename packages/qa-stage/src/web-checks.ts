import { maskedScreenshot, validMaskSelector } from "./screenshot-mask";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import axe from "axe-core";
import sharp from "sharp";
import {
  MAX_VISUAL_PNG_BYTES,
  type ExpectResult,
  type JsonObject,
  visualBaselineKeySchema,
  type VisualInput,
  type WebEvidenceCondition,
} from "@corvo/qa-engine/protocol";
import type { PageView, PageViews } from "./page-views";

type VisualCondition = Extract<WebEvidenceCondition, { type: "web.visual" }>;
type A11yCondition = Extract<WebEvidenceCondition, { type: "web.a11y" }>;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const maxPixels = 6_553_600;
const defaultMask = "input,textarea,select,[contenteditable],[data-open-qa-redact],iframe";

async function saveEvidence(pages: PageViews, name: string, data: Buffer | JsonObject) {
  const path = `evidence/${name}`;
  await mkdir(join(pages.dir, "evidence"), { recursive: true });
  const payload = Buffer.isBuffer(data)
    ? data
    : JSON.stringify(pages.redactEvidence(data, [], { full: true }));
  await writeFile(join(pages.dir, path), payload);
  return path;
}

async function decodePng(data: Buffer) {
  if (data.length > MAX_VISUAL_PNG_BYTES) throw new Error("PNG exceeds evidence limit");
  const image = sharp(data, { limitInputPixels: maxPixels, failOn: "warning" });
  if ((await image.metadata()).format !== "png") throw new Error("Expected a PNG");
  return image.toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

export async function visualCheck(
  pages: PageViews,
  entry: PageView,
  condition: VisualCondition,
  input: VisualInput | undefined,
  signal?: AbortSignal
): Promise<ExpectResult> {
  const device = entry.info.browserSettings;
  if (
    !input ||
    !device ||
    input.key.check !== condition.baseline ||
    !Object.entries(device).every(
      ([key, value]) =>
        JSON.stringify(value) === JSON.stringify(input.key.device[key as keyof typeof device])
    )
  )
    return {
      passed: false,
      reason: "Visual baseline key is unavailable for this view",
      evidence: { invalid: true },
    };
  if (!pages.reserveVisualBaseline(input.attemptId, input.key.check))
    return {
      passed: false,
      reason: "Visual baseline check ID already used or capture limit reached",
      evidence: { invalid: true },
    };

  const capture = {
    mask: [defaultMask, ...condition.mask],
    fonts: "document.fonts.ready",
    animations: "disabled",
    scale: "device",
  };
  const prefix = `visual-${randomUUID()}`;
  const key = visualBaselineKeySchema.parse(input.key);
  const fingerprint = sha256(Buffer.from(JSON.stringify(key)));
  const repositoryPath = `baselines/web/${key.check}/${fingerprint}`;
  const details = {
    key,
    repositoryPath,
    attemptId: input.attemptId,
    threshold: condition.maxDiffRatio,
    capture,
  };
  const artifactPaths: string[] = [];
  const evidence: JsonObject = { terminal: true, ...details, artifactPaths };
  let passed = false;
  let reason: string | undefined;
  try {
    for (const [index, selector] of condition.mask.entries()) {
      if (!(await validMaskSelector(entry.page, selector))) {
        reason = `Invalid visual mask selector at index ${index}: ${selector}`;
        throw new Error("Invalid visual mask");
      }
    }
    const viewport = device.viewport;
    if (viewport.width * viewport.height * device.deviceScaleFactor ** 2 > maxPixels)
      throw new Error("Viewport exceeds evidence limit");
    await entry.page
      .locator("html")
      .evaluate(() => document.fonts.ready.then(() => undefined), undefined, { signal });
    const { buffer: actual, masked } = await maskedScreenshot(entry.page, {
      type: "png",
      animations: "disabled",
      scale: "device",
      mask: capture.mask,
      maskColor: "#777777",
      signal,
    });
    evidence.shotMasked = masked;
    const actualImage = await decodePng(actual);
    evidence.actualSha256 = sha256(actual);
    artifactPaths.push(await saveEvidence(pages, `${prefix}-actual.png`, actual));
    if (!input.baseline) {
      reason = "Visual baseline is missing";
    } else {
      const { manifest, png } = input.baseline;
      const baseline = Buffer.from(png, "base64");
      if (
        sha256(baseline) !== manifest.sha256 ||
        JSON.stringify(manifest.key) !== JSON.stringify(key)
      )
        throw new Error("Baseline identity does not match");
      const expected = await decodePng(baseline);
      evidence.baseline = manifest;
      // Publish decoded pixels so a repository PNG cannot inject arbitrary metadata chunks.
      const expectedPng = await sharp(expected.data, { raw: expected.info }).png().toBuffer();
      if (expectedPng.length > MAX_VISUAL_PNG_BYTES)
        throw new Error("Expected evidence exceeds limit");
      artifactPaths.push(await saveEvidence(pages, `${prefix}-expected.png`, expectedPng));

      const { width, height } = actualImage.info;
      const sameSize = width === expected.info.width && height === expected.info.height;
      const diff = Buffer.alloc(actualImage.data.length);
      let changed = 0;
      for (let offset = 0; offset < diff.length; offset += 4) {
        const pixel =
          !sameSize ||
          actualImage.data[offset] !== expected.data[offset] ||
          actualImage.data[offset + 1] !== expected.data[offset + 1] ||
          actualImage.data[offset + 2] !== expected.data[offset + 2] ||
          actualImage.data[offset + 3] !== expected.data[offset + 3];
        if (pixel) changed++;
        diff[offset] = pixel ? 255 : 220;
        diff[offset + 1] = pixel ? 0 : 220;
        diff[offset + 2] = pixel ? 90 : 220;
        diff[offset + 3] = 255;
      }
      const diffRatio = changed / (width * height);
      evidence.difference = {
        changed,
        diffRatio,
        actual: { width, height },
        expected: { width: expected.info.width, height: expected.info.height },
      };
      artifactPaths.push(
        await saveEvidence(
          pages,
          `${prefix}-diff.png`,
          await sharp(diff, { raw: { width, height, channels: 4 } })
            .png()
            .toBuffer()
        )
      );
      passed = sameSize && diffRatio <= condition.maxDiffRatio;
      if (!passed)
        reason = sameSize ? "Visual difference exceeds threshold" : "Visual dimensions differ";
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && /Timeout/.test(error.name)) reason = "Visual capture timed out";
    else reason ??= "Visual capture or baseline is invalid";
  }
  artifactPaths.push(
    await saveEvidence(pages, `${prefix}.json`, { ...evidence, passed, reason: reason ?? null })
  );
  return { passed, evidence, ...(reason && { reason }) };
}

export async function accessibilityCheck(
  pages: PageViews,
  entry: PageView,
  condition: A11yCondition,
  signal?: AbortSignal
): Promise<ExpectResult> {
  // The stage closes all extra tabs, including the aggregation tab that axe
  // normally opens. Legacy mode scans the view and its same-origin frames.
  const result = await new AxeBuilder({ page: entry.page, axeSource: axe.source })
    .setLegacyMode()
    .withTags(condition.tags)
    .analyze();
  signal?.throwIfAborted();
  let unwaived = 0;
  let reported = 0;
  let total = 0;
  const exemptions = condition.exemptions.map((item) => ({ ...item, matched: 0 }));
  const violations = result.violations.slice(0, 50).map((rule) => ({
    rule: rule.id,
    impact: rule.impact ?? null,
    nodeCount: rule.nodes.length,
    nodes: rule.nodes.slice(0, 120).flatMap((node) => {
      if (reported >= 120) return [];
      reported++;
      // Axe can return nested selectors for frames and shadow roots. Only exact,
      // single selectors can be waived. Raw HTML and failure summaries are omitted.
      const target =
        node.target.length === 1 && typeof node.target[0] === "string" ? node.target[0] : undefined;
      const waiver = exemptions.find((item) => item.rule === rule.id && item.target === target);
      if (waiver) waiver.matched++;
      else unwaived++;
      return [
        {
          target:
            node.target.length <= 8 && JSON.stringify(node.target).length <= 400
              ? node.target
              : ["[omitted]"],
          impact: node.impact ?? rule.impact ?? null,
          exemption: waiver ? { rule: waiver.rule, reason: waiver.reason } : null,
        },
      ];
    }),
  }));
  for (const rule of result.violations) total += rule.nodes.length;
  const truncated = reported < total;
  const passed = unwaived === 0 && !truncated;
  const evidence: JsonObject = {
    terminal: true,
    engine: { name: result.testEngine.name, version: result.testEngine.version },
    tags: condition.tags,
    rules: [
      ...new Set(
        [...result.passes, ...result.violations, ...result.incomplete, ...result.inapplicable].map(
          (rule) => rule.id
        )
      ),
    ].sort(),
    manualReview: result.incomplete.map((rule) => rule.id).sort(),
    violations,
    exemptions,
    unwaived,
    total,
    truncated,
  };
  const path = await saveEvidence(pages, `a11y-${randomUUID()}.json`, { ...evidence, passed });
  return {
    passed,
    ...(!passed && { reason: "Accessibility violations require attention" }),
    evidence: { ...evidence, artifactPaths: [path] },
  };
}
