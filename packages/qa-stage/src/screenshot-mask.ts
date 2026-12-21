// Registered values stay in the stage process. Chromium supplies layout text and
// bounds, including open/closed shadow trees, without evaluating application JS.
import type { CDPSession, Page } from "playwright";
import sharp from "sharp";

const opaqueTags = new Set(["CANVAS", "IMG", "IMAGE", "SVG", "VIDEO", "OBJECT", "EMBED"]);
const privateTags = new Set(["INPUT", "TEXTAREA", "SELECT", "IFRAME", "FRAME"]);
const policies = new WeakMap<Page, { values: ReadonlySet<string>; selectors: readonly string[] }>();
export function setScreenshotPolicy(
  page: Page,
  values: ReadonlySet<string>,
  selectors: readonly string[]
) {
  policies.set(page, { values, selectors });
}

interface Options {
  type?: "png";
  scale?: "css" | "device";
  animations?: "disabled";
  mask?: string[];
  maskColor?: string;
  signal?: AbortSignal;
  verifyPoint?: { x: number; y: number };
  clip?: { x: number; y: number; width: number; height: number };
}

async function selectedNodes(session: CDPSession, selectors: string[]) {
  const selected = new Set<number>();
  if (!selectors.length) return selected;
  const { root } = await session.send("DOM.getDocument", { depth: -1, pierce: true });
  const ids = new Map<number, number>();
  const roots = [root.nodeId];
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    ids.set(node.nodeId, node.backendNodeId);
    for (const shadow of node.shadowRoots ?? []) {
      roots.push(shadow.nodeId);
      pending.push(shadow);
    }
    for (const child of node.children ?? []) pending.push(child);
  }
  for (const nodeId of roots) {
    const result = await session.send("DOM.querySelectorAll", {
      nodeId,
      selector: selectors.join(","),
    });
    for (const id of result.nodeIds) {
      const backend = ids.get(id);
      if (backend === undefined) throw new Error("Mask target changed");
      selected.add(backend);
    }
  }
  return selected;
}

async function generation(session: CDPSession) {
  const { metrics } = await session.send("Performance.getMetrics");
  const counters = metrics.filter((m) => m.name === "LayoutCount" || m.name === "RecalcStyleCount");
  if (counters.length !== 2) throw new Error("Layout counters unavailable");
  return counters.map((m) => m.value).join(",");
}

async function layout(session: CDPSession, values: ReadonlySet<string>, selected: Set<number>) {
  const { documents, strings } = await session.send("DOMSnapshot.captureSnapshot", {
    computedStyles: ["background-image", "text-shadow", "filter", "-webkit-box-reflect"],
  });
  const doc = documents[0]!;
  const rects: number[][] = [];
  const opaque: number[][] = [];
  // Flat-tree ancestry covers shadow DOM and overflowing children of a marked element.
  const hidden = new Set<number>();
  const effects = new Set<number>();
  for (const [i, node] of doc.layout.nodeIndex.entries()) {
    if (doc.layout.styles[i]!.slice(1).some((key) => strings[key] && strings[key] !== "none"))
      effects.add(node);
  }
  for (const [i, name] of doc.nodes.nodeName!.entries()) {
    if (effects.has(doc.nodes.parentIndex![i]!)) effects.add(i);
    if (
      selected.has(doc.nodes.backendNodeId![i]!) ||
      hidden.has(doc.nodes.parentIndex![i]!) ||
      privateTags.has(strings[name]!) ||
      doc.nodes.attributes?.[i]?.some(
        (key, j) =>
          j % 2 === 0 && ["contenteditable", "data-open-qa-redact"].includes(strings[key]!)
      )
    )
      hidden.add(i);
  }
  // Join adjacent layout text so inline markup cannot split a registered value.
  const runs = doc.layout.text.map((index) => strings[index] ?? "");
  const full = runs.join("");
  if (full.length > 4_000_000 || full.length * values.size > 64_000_000)
    throw new Error("Mask scan exceeds size limit");
  const coverage = new Int32Array(full.length + 1);
  for (const value of values) {
    if (!value) continue;
    for (let at = full.indexOf(value); at >= 0; at = full.indexOf(value, at + 1)) {
      coverage[at]!++;
      coverage[at + value.length]!--;
    }
  }
  let depth = 0,
    offset = 0;
  for (const [i, rendered] of runs.entries()) {
    const node = doc.layout.nodeIndex[i]!;
    let mask = hidden.has(node);
    for (let j = 0; j < rendered.length; j++) {
      depth += coverage[offset++]!;
      if (depth) mask = true;
    }
    const raw = strings[doc.nodes.nodeValue?.[node] ?? -1];
    if (!mask && raw && rendered && raw !== rendered) {
      for (const value of values)
        if (raw.includes(value)) {
          mask = true;
          break;
        }
    }
    const bounds = doc.layout.bounds[i]!;
    const style = doc.layout.styles[i]!.map((index) => strings[index]);
    if (mask) {
      if (effects.has(node)) throw new Error("Sensitive paint extends beyond layout bounds");
      rects.push(bounds);
    } else if (
      opaqueTags.has(strings[doc.nodes.nodeName![node]!]!.toUpperCase()) ||
      style[0]?.includes("url(")
    )
      opaque.push(bounds);
  }
  const { cssVisualViewport: viewport } = await session.send("Page.getLayoutMetrics");
  return {
    frame: strings[doc.frameId],
    root: doc.nodes.backendNodeId?.[0],
    rects,
    opaque,
    viewport,
  };
}

export async function maskedScreenshot(page: Page, options: Options = {}) {
  const policy = policies.get(page);
  const viewport = page.viewportSize()!;
  let session: CDPSession | undefined;
  let width = options.clip?.width ?? viewport.width;
  let height = options.clip?.height ?? viewport.height;
  try {
    if (!policy) throw new Error("Screenshot policy unavailable");
    const { values, selectors } = policy;
    session = await page.context().newCDPSession(page);
    await session.send("Performance.enable");
    const registrySize = values.size;
    const rules = [...selectors, ...(options.mask ?? [])];
    const selected = await selectedNodes(session, rules);
    const before = await layout(session, values, selected);
    const start = await generation(session);
    const png = await page.screenshot({
      type: "png",
      scale: options.scale,
      clip: options.clip,
      signal: options.signal,
      animations: options.animations,
      caret: "initial",
    });
    const after = await layout(session, values, await selectedNodes(session, rules));
    width = png.readUInt32BE(16);
    height = png.readUInt32BE(20);
    if ((await generation(session)) !== start) throw new Error("Page changed during screenshot");
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Mask layout changed");
    const { pageX, pageY, scale } = after.viewport;
    const x = pageX + (options.clip?.x ?? 0);
    const y = pageY + (options.clip?.y ?? 0);
    const sx = (width * scale) / (options.clip?.width ?? viewport.width);
    const sy = (height * scale) / (options.clip?.height ?? viewport.height);
    const overlays: Parameters<ReturnType<typeof sharp>["composite"]>[0] = [];
    const verified = !after.opaque.some(
      ([left, top, w, h]) =>
        w! > 0 &&
        h! > 0 &&
        left! + w! > x &&
        top! + h! > y &&
        left! < x + width / sx &&
        top! < y + height / sy
    );
    let area = 0;
    const point = options.verifyPoint;
    for (const [left, top, w, h] of after.rects) {
      if (![left, top, w, h].every(Number.isFinite)) throw new Error("Invalid mask bounds");
      const px = Math.max(0, Math.floor((left! - x) * sx) - 2);
      const py = Math.max(0, Math.floor((top! - y) * sy) - 2);
      const right = Math.min(width, Math.ceil((left! + w! - x) * sx) + 2);
      const bottom = Math.min(height, Math.ceil((top! + h! - y) * sy) + 2);
      if (right <= px || bottom <= py) continue;
      if (point) {
        const pointX = (point.x - (options.clip?.x ?? 0)) * sx;
        const pointY = (point.y - (options.clip?.y ?? 0)) * sy;
        if (px <= pointX && pointX < right && py <= pointY && pointY < bottom)
          throw new Error("Replay target is covered by a mask");
      }
      area += (right - px) * (bottom - py);
      if (area > 40_000_000 || overlays.length >= 2048)
        throw new Error("Mask area exceeds capture limit");
      overlays.push({
        left: px,
        top: py,
        input: {
          create: {
            width: right - px,
            height: bottom - py,
            channels: 3,
            background: options.maskColor ?? "black",
          },
        },
      });
    }
    const buffer = overlays.length ? await sharp(png).composite(overlays).png().toBuffer() : png;
    options.signal?.throwIfAborted();
    if (values.size !== registrySize) throw new Error("Mask policy changed during capture");
    return {
      buffer,
      masked: verified,
      available: true,
    };
  } catch {
    options.signal?.throwIfAborted();
    if (page.isClosed()) throw new Error("Screenshot page closed");
    // Never publish the intermediate raster when a selector, frame or scan fails.
    return {
      buffer: await sharp({ create: { width, height, channels: 3, background: "black" } })
        .png()
        .toBuffer(),
      masked: false,
      available: false,
    };
  } finally {
    await session?.detach().catch(() => {});
  }
}
