import { Replayer, type playerConfig } from "@rrweb/replay";
import { inIsolatedSurface } from "./isolated-surface";
import { patchRootRules } from "./root-rules";

// rrweb adopts constructed sheets on a Document via defaultView, or on a shadow
// host via ownerDocument. Our detached Document has no browsing context. Only
// document-adoption events get this internal mirror key (unrepresentable in JSON).
const surfaceId = Number.NaN;

export function createReplayer(
  surface: "iframe" | "shadow",
  ...[events, config]: ConstructorParameters<typeof Replayer>
) {
  if (surface === "iframe") return new Replayer(events, config);
  let documentId: number | undefined;
  const adapted = events.map((event) => {
    if (typeof event === "string") return event;
    if (event.type === 2) documentId = event.data.node.id;
    if (
      event.type === 3 &&
      event.data.source === 15 &&
      documentId !== undefined &&
      event.data.id === documentId
    )
      return { ...event, data: { ...event.data, id: surfaceId } };
    // Commit asynchronous constructed-sheet replacements at their replay timestamp
    // so a seek and the following CSSOM events observe the same rule list.
    if (
      event.type === 3 &&
      event.data.source === 8 &&
      event.data.styleId &&
      event.data.replace !== undefined
    )
      return {
        ...event,
        data: {
          ...event.data,
          replace: undefined,
          replaceSync: event.data.replaceSync ?? event.data.replace,
        },
      };
    return event;
  });
  return inIsolatedSurface(
    () =>
      new Replayer(adapted, {
        ...config,
        plugins: [...(config?.plugins ?? []), rootStylesPlugin()],
      })
  );
}

function rootStylesPlugin(): NonNullable<playerConfig["plugins"]>[number] {
  const seen = new WeakSet<CSSStyleSheet>();
  const dirty = new Set<CSSStyleSheet>();
  let shadow: ShadowRoot | undefined;
  let scanSheets = false;
  let scheduled = false;
  function flush() {
    if (scanSheets && shadow) {
      for (const sheet of Array.from(shadow.styleSheets)) {
        if (!seen.has(sheet)) dirty.add(sheet);
      }
    }
    scanSheets = false;
    for (const sheet of dirty) {
      patchRootRules(sheet);
      seen.add(sheet);
    }
    dirty.clear();
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      flush();
    });
  }
  function update(sheet: CSSStyleSheet | null) {
    if (!sheet) return;
    dirty.add(sheet);
    schedule();
  }
  return {
    onBuild(node, { replayer }) {
      const surface = replayer.iframe;
      if (!surface.shadowRoot) return;
      // Rebuild restores element scroll offsets before its document callback.
      // The assembled html subtree is already attached at this point.
      if (
        node !== surface.contentDocument &&
        (node.nodeName !== "HTML" || node !== surface.contentDocument?.documentElement)
      )
        return;
      replayer.getMirror().replace(surfaceId, surface);
      if (shadow !== surface.shadowRoot) {
        shadow = surface.shadowRoot;
        // rrweb emits flush after casting a seek's synchronous events, before
        // control returns to ViewPlayer to measure the reconstructed DOM.
        replayer.on("flush", flush);
        shadow.addEventListener(
          "load",
          (event) => {
            if (event.target instanceof HTMLLinkElement || event.target instanceof HTMLStyleElement)
              update(event.target.sheet);
          },
          true
        );
      }
      // rrweb scrolls immediately after onBuild, forcing the initial style.
      scanSheets = true;
      flush();
    },
    handler(event, _, { replayer }) {
      if (event.type !== 3 || !shadow) return;
      const data = event.data;
      if (data.source === 0) {
        scanSheets = true;
        const touchesSheet = (id: number) => {
          const node = replayer.getMirror().getNode(id);
          const el = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node;
          return el instanceof HTMLStyleElement || el instanceof HTMLLinkElement;
        };
        if (
          data.texts.some((change) => touchesSheet(change.id)) ||
          data.adds.some(
            (change) => touchesSheet(change.node.id) || touchesSheet(change.parentId)
          ) ||
          data.removes.some((change) => touchesSheet(change.parentId)) ||
          data.attributes.some((change) => touchesSheet(change.id))
        )
          flush();
        else schedule();
      }
      if (data.source === 8 && data.id) {
        const node = replayer.getMirror().getNode(data.id);
        if (
          (node instanceof HTMLStyleElement || node instanceof HTMLLinkElement) &&
          node.getRootNode() === shadow
        )
          update(node.sheet);
      }
      if (data.source === 15 || (data.source === 8 && data.styleId))
        for (const sheet of shadow.adoptedStyleSheets) update(sheet);
    },
  };
}
