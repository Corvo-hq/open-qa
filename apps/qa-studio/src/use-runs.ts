"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RunsResult } from "./runs-types";
import { runsSearch, type RunsQuery } from "./runs-query";
import { readSaved, writeSaved, type Saved, type Snapshot } from "./runs-cache";
import { sameRuns } from "./runs-compare";

type View = {
  key: string;
  current: Snapshot | null;
  pending: Snapshot | null;
  loading: boolean;
  busy: boolean;
  error: "initial" | "refresh" | "more" | "session" | null;
};
export function useRuns(projectId: string, query: RunsQuery) {
  const search = runsSearch({ ...query, cursor: undefined, since: undefined });
  const key = `${projectId}?${search}`;
  const [view, setView] = useState<View>({
    key,
    current: null,
    pending: null,
    loading: true,
    busy: false,
    error: null,
  });
  const actions = useRef<{ refresh: () => void; more: () => void }>({ refresh() {}, more() {} });
  const current = useRef<Snapshot | null>(null);
  const pendingRestore = useRef<Saved | null>(null);

  useLayoutEffect(() => {
    const restore = pendingRestore.current;
    if (view.key !== key || !view.current || !restore) return;
    pendingRestore.current = null;
    // The cached rows are now in the DOM, even if the refresh is still in flight.
    window.scrollTo(0, restore.y);
    const { id, href, name } = restore.focus;
    const selector = id
      ? `#${CSS.escape(id)}`
      : href
        ? `a[href="${CSS.escape(href)}"]`
        : name
          ? `[name="${CSS.escape(name)}"]`
          : "";
    if (selector)
      [...document.querySelectorAll<HTMLElement>(selector)]
        .find((node) => node.getClientRects().length)
        ?.focus({ preventScroll: true });
  }, [key, view.key, view.current]);

  useEffect(() => {
    let active = true;
    let busy = false;
    let expired = false;
    const controller = new AbortController();
    const restore = readSaved(key);
    current.current = restore?.snapshot ?? null;
    async function request(cursor?: string, since?: number | null) {
      const params = new URLSearchParams(search);
      if (cursor) params.set("cursor", cursor);
      if (since !== undefined && since !== null) params.set("since", String(since));
      const response = await fetch(`/api/projects/${projectId}/runs?${params}`, {
        signal: controller.signal,
        cache: "no-store",
        redirect: "error",
      });
      if (response.status === 401) {
        expired = true;
        throw new Error("session");
      }
      if (!response.ok) throw new Error("unavailable");
      const result: RunsResult = await response.json();
      if (result.kind !== "success") throw new Error("unavailable");
      return result;
    }
    async function load(mode: "initial" | "refresh" | "more") {
      if (busy || expired || !active) return;
      if (mode === "more" && !current.current?.data.nextCursor) return;
      busy = true;
      setView((value) => ({ ...value, busy: mode !== "refresh" }));
      try {
        const previous = current.current;
        const first = await request(
          mode === "more" ? previous!.data.nextCursor! : undefined,
          mode === "more" ? previous!.data.since : undefined
        );
        let data = first.data;
        let pages = 1;
        if (mode === "more") {
          data = {
            ...data,
            rows: [
              ...previous!.data.rows,
              ...data.rows.filter((row) => !previous!.data.rows.some((old) => old.id === row.id)),
            ],
          };
          pages = previous!.pages + 1;
        } else {
          while (data.nextCursor && pages < (previous?.pages ?? 1)) {
            const next = await request(data.nextCursor, first.data.since);
            data = {
              ...data,
              rows: [...data.rows, ...next.data.rows],
              nextCursor: next.data.nextCursor,
            };
            pages++;
          }
        }
        if (!active) return;
        const snapshot = { data, capturedAt: first.capturedAt, pages };
        if (mode === "refresh" && previous && !sameRuns(previous.data, data)) {
          setView((value) => ({ ...value, pending: snapshot, error: null }));
        } else {
          current.current = snapshot;
          setView({
            key,
            current: snapshot,
            pending: null,
            error: null,
            loading: false,
            busy: false,
          });
        }
      } catch {
        if (active)
          setView((value) => ({
            ...value,
            error: expired ? "session" : mode,
            loading: false,
            busy: false,
          }));
      } finally {
        busy = false;
      }
    }
    actions.current = {
      refresh: () => void load(current.current ? "refresh" : "initial"),
      more: () => void load("more"),
    };
    queueMicrotask(() => {
      if (!active) return;
      pendingRestore.current = restore ?? null;
      setView({
        key,
        current: restore?.snapshot ?? null,
        pending: null,
        loading: !restore,
        busy: false,
        error: null,
      });
      void load(restore ? "refresh" : "initial");
    });
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") void load("refresh");
    }, 10000);
    let focus = restore?.focus ?? { id: "", href: null, name: null };
    function remember() {
      if (!current.current) return;
      const element = document.activeElement;
      // React removes the list before effect cleanup. Preserve the last real
      // focus target instead of replacing it with body during navigation.
      if (
        element instanceof HTMLElement &&
        element !== document.body &&
        element.getClientRects().length
      )
        focus = {
          id: element.id,
          href: element.getAttribute("href"),
          name: element.getAttribute("name"),
        };
      writeSaved(key, {
        snapshot: current.current,
        y: window.scrollY,
        focus,
      });
    }
    window.addEventListener("pagehide", remember);
    window.addEventListener("scroll", remember, { passive: true });
    document.addEventListener("focusin", remember);
    return () => {
      remember();
      active = false;
      pendingRestore.current = null;
      controller.abort();
      clearInterval(poll);
      window.removeEventListener("pagehide", remember);
      window.removeEventListener("scroll", remember);
      document.removeEventListener("focusin", remember);
    };
  }, [key, projectId, search]);
  const selected =
    view.key === key ? view : { ...view, current: null, pending: null, loading: true, error: null };
  return {
    ...selected,
    refresh: () => actions.current.refresh(),
    more: () => actions.current.more(),
    apply: () => {
      if (!view.pending) return;
      current.current = view.pending;
      setView((value) => ({ ...value, current: value.pending, pending: null, error: null }));
    },
  };
}
