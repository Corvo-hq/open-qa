import { z } from "zod";
import { hitLocator, playwrightTarget, waitForRecordedLink } from "./playwright-target";
import { describeTarget } from "./web-tools";
import { replayLocator, verifyReplayCrop } from "./page-replay";
import type { Page } from "playwright";
import { idSchema, screenToolNames, type JsonObject } from "@corvo/qa-engine/protocol";
import { StageError } from "./drivers";
import type { PageViews } from "./page-views";
import {
  movePointer,
  pixelScreenshot,
  pixelTarget,
  saveTargetCrop,
  type PixelTarget,
} from "./page-pixels";
import type { ToolCommand, ToolContext, ToolOutput } from "./surface-adapter";
import type { PixelFallback } from "./web-tools";

const coordinate = z.number().finite().nonnegative();
const point = { x: coordinate, y: coordinate };
const view = { view: idSchema };
const pair = z.tuple([coordinate, coordinate]);
const schemas = {
  screen_click: z.strictObject({ ...view, ...point }),
  screen_double_click: z.strictObject({ ...view, ...point }),
  screen_drag: z.strictObject({ ...view, from: pair, to: pair }),
  screen_type: z.strictObject({ ...view, text: z.string().max(16000) }),
  screen_key: z.strictObject({ ...view, key: z.string().min(1).max(100) }),
  screen_scroll: z.strictObject({
    ...view,
    ...point,
    deltaX: z.number().finite().min(-10000).max(10000).default(0),
    deltaY: z.number().finite().min(-10000).max(10000),
  }),
} satisfies Record<(typeof screenToolNames)[number], z.ZodType>;

async function execute(
  tool: string,
  args: JsonObject,
  page: Page,
  context: ToolContext,
  dir: string,
  output: ToolOutput
): Promise<ToolOutput> {
  context.signal?.throwIfAborted();
  if (tool === "screen_type" || tool === "screen_key") {
    const focused = page.locator(":focus");
    if (context.replay) {
      const expected = await replayLocator(page, context);
      if (
        !(await expected.evaluate((node) => node === document.activeElement, undefined, {
          signal: context.signal,
        }))
      )
        throw new StageError(409, "replay_focus_changed", "Replay keyboard focus changed");
    }
    output.target = await describeTarget(focused, undefined, context).catch(() => undefined);
  } else if (context.replay) {
    const verified = await verifyReplayCrop(page, context);
    const from = tool === "screen_drag" ? (args.from as number[]) : [args.x, args.y];
    if (verified.x !== Number(from[0]) || verified.y !== Number(from[1]))
      throw new StageError(409, "replay_target_changed", "Replay coordinates changed");
    if (tool === "screen_drag") {
      const target = context.replay.target;
      const to = args.to as number[];
      if (
        target?.layer !== "pixel" ||
        !target.end ||
        target.end.x !== to[0] ||
        target.end.y !== to[1]
      )
        throw new StageError(409, "replay_target_changed", "Replay drag destination changed");
      await verifyReplayCrop(page, {
        ...context,
        replay: {
          ...context.replay,
          cropImage: context.replay.endCropImage,
          target: { ...target, x: target.end.x, y: target.end.y, point: undefined },
        },
      });
    }
  }
  if (tool === "screen_type") {
    for (const text of String(args.text).match(/[\x20-\x7e]+|[^\x20-\x7e]+/g) ?? []) {
      context.signal?.throwIfAborted();
      if (/^[\x20-\x7e]+$/.test(text)) await page.keyboard.type(text);
      else await page.keyboard.insertText(text);
    }
    return output;
  }
  if (tool === "screen_key") {
    await page.keyboard.press(String(args.key));
    return output;
  }
  let target: PixelTarget;
  let end: PixelTarget | undefined;
  if (tool === "screen_drag") {
    const from = args.from as number[],
      to = args.to as number[];
    target = pixelTarget(page, from[0]!, from[1]!);
    end = pixelTarget(page, to[0]!, to[1]!);
  } else target = pixelTarget(page, Number(args.x), Number(args.y));
  output.target = target;
  try {
    Object.assign(target, await saveTargetCrop(page, target, dir, context));
    if (end)
      target.end = {
        x: end.x,
        y: end.y,
        ...(await saveTargetCrop(page, end, dir, context)),
      };
  } catch {
    output.data.cropError = "crop_unavailable";
  }
  context.signal?.throwIfAborted();
  switch (tool) {
    case "screen_click":
    case "screen_double_click": {
      const before = page.url();
      if (context.recordPlaywright) {
        const locator = await hitLocator(page, target.point);
        if (locator) {
          const { role, name } = await describeTarget(locator, undefined, context);
          if (role)
            output.evidence = {
              hitTarget: { role, name: name ?? "" },
              locator: await playwrightTarget(locator, page, role, name ?? ""),
            };
        }
      }
      await movePointer(page, target);
      await page.mouse.click(target.point.x, target.point.y, {
        clickCount: tool === "screen_double_click" ? 2 : 1,
      });
      if (context.recordPlaywright)
        await waitForRecordedLink(
          page,
          before,
          (output.evidence?.locator as JsonObject | undefined)?.href,
          context.signal
        );
      break;
    }
    case "screen_drag": {
      await movePointer(page, target);
      const started = Date.now();
      target.path = [{ x: target.x, y: target.y, t: 0 }];
      await page.mouse.down();
      try {
        await movePointer(page, end!);
        target.path.push({ x: end!.x, y: end!.y, t: Date.now() - started });
      } finally {
        await page.mouse.up();
      }
      break;
    }
    case "screen_scroll":
      await movePointer(page, target);
      await page.mouse.wheel(
        Number(args.deltaX) / target.scale.x,
        Number(args.deltaY) / target.scale.y
      );
      break;
  }
  return output;
}
export function screenTools(views: PageViews, dir: string): ToolCommand[] {
  return screenToolNames.map((name) => ({
    name,
    inputSchema: schemas[name],
    scope: "view" as const,
    description:
      name === "screen_type" || name === "screen_key"
        ? `${name.replaceAll("_", " ")} in the focused element. Use view_screenshot to inspect the result.`
        : `${name.replaceAll("_", " ")}; coordinates and scroll deltas use the latest screenshot's pixels. Use view_screenshot to inspect the result.`,
    captureTarget: (args, context) =>
      views.run(context.view!, context, async (page, context) => {
        if (name === "screen_type" || name === "screen_key")
          return describeTarget(page.locator(":focus"), undefined, context);
        const from = name === "screen_drag" ? (args.from as number[]) : [args.x, args.y];
        const target = pixelTarget(page, Number(from[0]), Number(from[1]));
        const to = name === "screen_drag" ? (args.to as number[]) : undefined;
        const end = to && pixelTarget(page, to[0]!, to[1]!);
        const optionalCrop = (point: typeof target) =>
          saveTargetCrop(page, point, dir, context).catch(() => {
            context.signal?.throwIfAborted();
            return {};
          });
        Object.assign(target, await optionalCrop(target));
        if (end) {
          const crop = await optionalCrop(end);
          if ("crop" in crop) target.end = { x: end.x, y: end.y, ...crop };
        }
        return target;
      }),
    execute: (args, context) => {
      const output: ToolOutput = { data: {} };
      return views
        .run(context.view!, context, async (page, context) => {
          const beforeUrl = page.url();
          const result = await execute(name, args, page, context, dir, output);
          if (context.recordPlaywright)
            result.evidence = {
              frame: "main",
              beforeUrl,
              ...result.evidence,
              arrivedUrl: page.url(),
            };
          return result;
        })
        .catch((error) => ({
          ...output,
          error:
            error instanceof StageError
              ? { code: error.code, message: error.message }
              : { code: "screen_action_failed", message: "Screen action failed" },
        }));
    },
  }));
}

// Semantic verification cannot choose a safe visual target. Return the current image
// through the existing fallback hook so the agent can select coordinates itself.
export const screenshotFallback: PixelFallback = {
  async execute(_action, page, context) {
    const { coordinates, masked, ...image } = await pixelScreenshot(page, context);
    return {
      data: { ...coordinates, masked },
      image,
      error: {
        code: "pixel_fallback_required",
        message:
          "Semantic verification failed after two attempts; inspect the screenshot and use screen tools",
      },
    };
  },
};
