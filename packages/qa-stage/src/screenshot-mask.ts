// Registered values stay in the stage process. Chromium supplies layout text and
// bounds, including open/closed shadow trees, without evaluating application JS.
import type { CDPSession, Page } from "playwright";
import sharp from "sharp";

const opaqueTags = new Set(["CANVAS", "IMG", "IMAGE", "SVG", "VIDEO", "OBJECT", "EMBED"]);
const privateTags = new Set(["INPUT", "TEXTAREA", "SELECT", "IFRAME", "FRAME"]);
function localTag(name: string) {
  return name.slice(name.lastIndexOf(":") + 1).toUpperCase();
}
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
  maskColor?: "#777777" | "#000000";
  signal?: AbortSignal;
  verifyPoint?: { x: number; y: number };
  clip?: { x: number; y: number; width: number; height: number };
}

async function selectedNodes(session: CDPSession, selectors: string[]) {
  const selected = new Set<number>();
  let valid = true;
  if (!selectors.length) return { selected, valid };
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
    for (const selector of selectors) {
      const result = await session
        .send("DOM.querySelectorAll", { nodeId, selector })
        .catch(() => undefined);
      if (!result) {
        valid = false;
        continue;
      }
      for (const id of result.nodeIds) {
        const backend = ids.get(id);
        if (backend === undefined) throw new Error("Mask target changed");
        selected.add(backend);
      }
    }
  }
  return { selected, valid };
}

async function generation(session: CDPSession) {
  const { metrics } = await session.send("Performance.getMetrics");
  const counters = metrics.filter((m) => m.name === "LayoutCount" || m.name === "RecalcStyleCount");
  if (counters.length !== 2) throw new Error("Layout counters unavailable");
  return counters.map((m) => m.value).join(",");
}

function matchRuns(runs: string[], values: ReadonlySet<string>, matches: Set<number>) {
  const full = runs.join("");
  if (full.length > 4_000_000 || full.length * values.size > 64_000_000) return false;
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
    let mask = false;
    for (let j = 0; j < rendered.length; j++) {
      depth += coverage[offset++]!;
      if (depth) mask = true;
    }
    if (mask) matches.add(i);
  }
  return true;
}

// Computed lengths are in CSS pixels. Sum the possible extents of chained
// shadows/blur; color-only filters leave geometry unchanged.
function expansion(shadow: string, filter: string) {
  const source =
    shadow +
    " " +
    filter.replace(
      /(?:invert|grayscale|brightness|contrast|hue-rotate|saturate|sepia|opacity)\([^)]*\)/g,
      ""
    );
  return [...source.matchAll(/(-?[\d.]+)px/g)].reduce(
    (sum, m) => sum + 3 * Math.abs(Number(m[1])),
    0
  );
}

async function layout(session: CDPSession, values: ReadonlySet<string>, selected: Set<number>) {
  const { documents, strings } = await session.send("DOMSnapshot.captureSnapshot", {
    computedStyles: [
      "background-image",
      "text-shadow",
      "filter",
      "-webkit-box-reflect",
      "content",
      "border-image-source",
      "list-style-image",
      "mask-image",
      "font-size",
      "transform",
      "scale",
      "zoom",
    ],
  });
  const doc = documents[0]!;
  const rects: number[][] = [];
  const opaque: number[][] = [];
  // Flat-tree ancestry covers shadow DOM and overflowing children of a marked element.
  const hidden = new Set<number>();
  const effects = new Map<number, number>();
  const unknown = new Set<number>();
  const transformed = new Set<number>();
  const textShadows = new Map<number, number>();
  for (const [i, node] of doc.layout.nodeIndex.entries()) {
    const styles = doc.layout.styles[i]!.map((index) => strings[index] ?? "");
    const pad = expansion("", styles[2] ?? "");
    if (styles[1] && styles[1] !== "none") textShadows.set(node, expansion(styles[1], ""));
    if (styles.slice(9).some((item) => item && !["none", "1", "normal"].includes(item)))
      transformed.add(node);
    if (pad) effects.set(node, pad);
    if (styles[2]?.includes("url(") || (styles[3] && styles[3] !== "none")) unknown.add(node);
  }
  for (const [i, name] of doc.nodes.nodeName!.entries()) {
    const parent = doc.nodes.parentIndex![i]!;
    if (transformed.has(parent)) transformed.add(i);
    if (unknown.has(parent)) unknown.add(i);
    // Filters composite the whole subtree. Text shadows already inherit via computed style.
    if (effects.has(parent)) effects.set(i, (effects.get(i) ?? 0) + effects.get(parent)!);
    if (
      selected.has(doc.nodes.backendNodeId![i]!) ||
      hidden.has(doc.nodes.parentIndex![i]!) ||
      privateTags.has(localTag(strings[name]!)) ||
      doc.nodes.attributes?.[i]?.some(
        (key, j) =>
          j % 2 === 0 && ["contenteditable", "data-open-qa-redact"].includes(strings[key]!)
      )
    )
      hidden.add(i);
  }
  const runs = doc.layout.text.map((index) => strings[index] ?? "");
  const matches = new Set<number>();
  let uncertain = !matchRuns(runs, values, matches);
  const originals = runs.map((rendered, i) =>
    rendered ? (strings[doc.nodes.nodeValue?.[doc.layout.nodeIndex[i]!] ?? -1] ?? rendered) : ""
  );
  if (originals.some((value, i) => value !== runs[i]) && !matchRuns(originals, values, matches))
    uncertain = true;
  for (const [i, node] of doc.layout.nodeIndex.entries()) {
    const mask = hidden.has(node) || matches.has(i);
    const bounds = doc.layout.bounds[i]!;
    const style = doc.layout.styles[i]!.map((index) => strings[index]);
    if (mask) {
      if (unknown.has(node)) uncertain = true;
      const pad =
        (effects.get(node) ?? 0) +
        (textShadows.get(node) ?? 0) +
        (matches.has(i) ? Math.ceil(parseFloat(style[8] ?? "0") * 0.25) || 0 : 0);
      if (pad && transformed.has(node)) uncertain = true;
      rects.push([bounds[0]! - pad, bounds[1]! - pad, bounds[2]! + 2 * pad, bounds[3]! + 2 * pad]);
    } else if (
      opaqueTags.has(localTag(strings[doc.nodes.nodeName![node]!]!)) ||
      [style[0], ...style.slice(4, 8)].some((value) => value?.includes("url("))
    )
      opaque.push(bounds);
  }
  const { cssVisualViewport: viewport } = await session.send("Page.getLayoutMetrics");
  return {
    frame: strings[doc.frameId],
    root: doc.nodes.backendNodeId?.[0],
    rects,
    opaque,
    uncertain,
    viewport,
  };
}

const idleSessions = new WeakMap<Page, CDPSession>();

export async function maskedScreenshot(page: Page, options: Options = {}) {
  const policy = policies.get(page);
  const viewport = page.viewportSize()!;
  const clip = options.clip;
  if (
    clip &&
    (clip.x < 0 ||
      clip.y < 0 ||
      clip.width <= 0 ||
      clip.height <= 0 ||
      clip.x + clip.width > viewport.width ||
      clip.y + clip.height > viewport.height)
  )
    throw new Error("Screenshot clip exceeds viewport");
  if (!policy) throw new Error("Screenshot policy unavailable");
  const { values, selectors } = policy;
  const idle = idleSessions.get(page);
  idleSessions.delete(page);
  const session = idle ?? (await page.context().newCDPSession(page));
  const rules = [...selectors, ...(options.mask ?? [])];
  const capture = (fallback = false) =>
    page.screenshot({
      type: "png",
      scale: options.scale,
      clip,
      ...(fallback && {
        mask: [
          page.locator(
            "input, textarea, select, iframe, frame, [contenteditable], [data-open-qa-redact]"
          ),
          ...selectors.map((selector) => page.locator("css=" + selector)),
        ],
        maskColor: options.maskColor ?? "#000000",
      }),
      animations: options.animations,
      caret: "initial",
      signal: options.signal,
    });
  let reusable = false;
  try {
    if (!idle) await session.send("Performance.enable");
    const read = async () => {
      try {
        const { selected, valid } = await selectedNodes(session, rules);
        const state = await layout(session, values, selected);
        state.uncertain ||= !valid;
        return state;
      } catch {
        options.signal?.throwIfAborted();
        return undefined;
      }
    };
    for (let attempt = 0; ; attempt++) {
      const size = values.size;
      const before = await read();
      const start = await generation(session);
      const png = await capture(!before);
      const after = await read();
      const stable =
        !!before &&
        !!after &&
        start === (await generation(session)) &&
        JSON.stringify(before) === JSON.stringify(after) &&
        values.size === size;
      if (!stable && attempt === 0) continue;
      const width = png.readUInt32BE(16),
        height = png.readUInt32BE(20);
      const masks: { left: number; top: number; right: number; bottom: number }[] = [];
      let verified = stable;
      let covered = false;
      for (const state of stable ? [after] : [before, after]) {
        if (!state) continue;
        const { pageX, pageY, scale } = state.viewport;
        const x = pageX + (clip?.x ?? 0),
          y = pageY + (clip?.y ?? 0);
        const sx = (width * scale) / (clip?.width ?? viewport.width),
          sy = (height * scale) / (clip?.height ?? viewport.height);
        if (
          state.uncertain ||
          state.opaque.some(
            ([l, t, w, h]) =>
              w! > 0 &&
              h! > 0 &&
              l! + w! > x &&
              t! + h! > y &&
              l! < x + width / sx &&
              t! < y + height / sy
          )
        )
          verified = false;
        for (const [l, t, w, h] of state.rects) {
          if (![l, t, w, h].every(Number.isFinite)) {
            verified = false;
            covered = true;
            continue;
          }
          const left = Math.max(0, Math.floor((l! - x) * sx) - 2),
            top = Math.max(0, Math.floor((t! - y) * sy) - 2);
          const right = Math.min(width, Math.ceil((l! + w! - x) * sx) + 2),
            bottom = Math.min(height, Math.ceil((t! + h! - y) * sy) + 2);
          if (right <= left || bottom <= top) continue;
          if (options.verifyPoint) {
            const px = (options.verifyPoint.x - (clip?.x ?? 0)) * sx;
            const py = (options.verifyPoint.y - (clip?.y ?? 0)) * sy;
            covered ||= left <= px && px < right && top <= py && py < bottom;
          }
          // DOM layout order groups most descendants directly after their
          // container. Checking only the last accepted box keeps this linear.
          const last = masks.at(-1);
          if (
            !last ||
            last.left > left ||
            last.top > top ||
            last.right < right ||
            last.bottom < bottom
          )
            masks.push({ left, top, right, bottom });
        }
      }
      // Paint directly into one RGB buffer so an editor with thousands of
      // outlying descendants cannot exhaust a compositor overlay budget.
      let buffer = png;
      if (masks.length) {
        const rgb = await sharp(png).removeAlpha().toColourspace("srgb").raw().toBuffer();
        const color = options.maskColor === "#777777" ? 119 : 0;
        for (const { left, top, right, bottom } of masks)
          for (let row = top; row < bottom; row++)
            rgb.fill(color, 3 * (row * width + left), 3 * (row * width + right));
        buffer = await sharp(rgb, { raw: { width, height, channels: 3 } })
          .png()
          .toBuffer();
      }
      options.signal?.throwIfAborted();
      reusable = true;
      return {
        buffer,
        masked: verified && values.size === size,
        pointVerified:
          !!options.verifyPoint && stable && !covered && !after?.uncertain && values.size === size,
      };
    }
  } finally {
    if (!reusable || page.isClosed() || idleSessions.has(page))
      await session.detach().catch(() => {});
    else idleSessions.set(page, session);
  }
}
