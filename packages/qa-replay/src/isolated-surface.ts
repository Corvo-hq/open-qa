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
