"use client";

import {
  createContext,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";

export type LinkProps = ComponentProps<"a"> & { href: string };
export type OnlineStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => boolean;
};
const browserOnline: OnlineStore = {
  subscribe(listener) {
    window.addEventListener("online", listener);
    window.addEventListener("offline", listener);
    return () => {
      window.removeEventListener("online", listener);
      window.removeEventListener("offline", listener);
    };
  },
  getSnapshot: () => navigator.onLine,
};
const serverOnline = () => true;
const Anchor = (props: LinkProps) => <a {...props} />;
const Runtime = createContext<{ Link: ComponentType<LinkProps>; online: OnlineStore }>({
  Link: Anchor,
  online: browserOnline,
});

/** Supply a router link and network store; native anchors and browser connectivity work without a provider. */
export function UiProvider({
  Link,
  online = browserOnline,
  children,
}: {
  Link: ComponentType<LinkProps>;
  online?: OnlineStore;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ Link, online }), [Link, online]);
  return <Runtime.Provider value={value}>{children}</Runtime.Provider>;
}
export function useUiLink() {
  return useContext(Runtime).Link;
}
export function useOnline() {
  const { online } = useContext(Runtime);
  return useSyncExternalStore(online.subscribe, online.getSnapshot, serverOnline);
}
