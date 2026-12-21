import { Replayer, type playerConfig } from "@rrweb/replay";
import { patchRootRules } from "./root-rules";

/** rrweb's nested iframe cannot be read from an opaque-origin sandbox. Use a
 * detached document facade backed by a shadow root inside that sandbox instead.
 * No recorded node enters the host application document. */
export function inIsolatedSurface<T>(operation: () => T): T {
  const original = document.createElement;
  const create = original.bind(document);
  let used = false;
  document.createElement = ((tag: string, options?: ElementCreationOptions) => {
    if (tag.toLowerCase() !== "iframe" || used) return create(tag, options);
    used = true;
    const surface = create("div"),
      shadow = surface.attachShadow({ mode: "open" });
    surface.dataset.rrwebSurface = "";
    surface.style.overflow = "hidden";
    const detached = document.implementation.createHTMLDocument("");
    shadow.appendChild(detached.documentElement.cloneNode(true));
    const doc = new Proxy(detached, {
      get(target, key) {
        if (key === "defaultView") return null;
        if (key === "documentElement") return shadow.querySelector("html");
        if (key === "head" || key === "body") return shadow.querySelector(key);
        if (key === "childNodes" || key === "firstChild" || key === "lastChild") return shadow[key];
        if (key === "scrollingElement") return surface;
        if (key === "open")
          return () => {
            shadow.adoptedStyleSheets = [];
            shadow.replaceChildren();
          };
        if (key === "close" || key === "write") return () => {};
        if (key === "appendChild")
          return (node: Node) => (node.nodeType === 10 ? node : shadow.appendChild(node));
        if (key === "removeChild") return shadow.removeChild.bind(shadow);
        if (key === "getElementById") return shadow.getElementById.bind(shadow);
        if (key === "getElementsByTagName") return (tag: string) => shadow.querySelectorAll(tag);
        if (key === "querySelector" || key === "querySelectorAll" || key === "contains")
          return shadow[key].bind(shadow);
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const localWindow = new Proxy(window, {
      get(target, key) {
        if (key === "document") return doc;
        if (key === "scrollTo") return surface.scrollTo.bind(surface);
        const value = Reflect.get(target, key, target);
        return typeof value === "function" && !/^[A-Z]/.test(String(key))
          ? value.bind(target)
          : value;
      },
    });
    Object.defineProperties(surface, {
      contentDocument: { value: doc },
      contentWindow: { value: localWindow },
    });
    return surface;
  }) as typeof document.createElement;
  try {
    return operation();
  } finally {
    document.createElement = original;
  }
}

// rrweb adopts constructed sheets on a Document via defaultView, or on a shadow
// host via ownerDocument. Our detached Document has no browsing context. Only
// document-adoption events get this internal mirror key (unrepresentable in JSON).
const surfaceId = Number.NaN;

export function createIsolatedReplayer(
  ...[events, config]: ConstructorParameters<typeof Replayer>
) {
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
  function update(sheet: CSSStyleSheet | null, force = false) {
    if (!sheet || (!force && seen.has(sheet))) return;
    // A seek can cast many DOM and insertRule events in a single task. Walk
    // each changed sheet once before paint, after rrweb has applied the batch.
    if (!dirty.size)
      queueMicrotask(() => {
        for (const changed of dirty) patchRootRules(changed);
        dirty.clear();
      });
    dirty.add(sheet);
    seen.add(sheet);
  }
  function updateSheets() {
    if (shadow) for (const sheet of Array.from(shadow.styleSheets)) update(sheet);
  }
  return {
    onBuild(node, { replayer }) {
      if (node !== replayer.iframe.contentDocument) return;
      const surface = replayer.iframe;
      if (!surface.shadowRoot) return;
      replayer.getMirror().replace(surfaceId, surface);
      if (shadow !== surface.shadowRoot) {
        shadow = surface.shadowRoot;
        shadow.addEventListener(
          "load",
          (event) => {
            if (event.target instanceof HTMLLinkElement || event.target instanceof HTMLStyleElement)
              update(event.target.sheet, true);
          },
          true
        );
      }
      updateSheets();
    },
    handler(event, _, { replayer }) {
      if (event.type !== 3 || !shadow) return;
      const data = event.data;
      if (data.source === 0) updateSheets();
      if (data.source === 8 && data.id) {
        const node = replayer.getMirror().getNode(data.id);
        if (
          (node instanceof HTMLStyleElement || node instanceof HTMLLinkElement) &&
          node.getRootNode() === shadow
        )
          update(node.sheet, true);
      }
      if (data.source === 15 || (data.source === 8 && data.styleId))
        for (const sheet of shadow.adoptedStyleSheets) update(sheet, true);
    },
  };
}
