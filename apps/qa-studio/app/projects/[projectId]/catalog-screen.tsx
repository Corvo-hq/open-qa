"use client";
import { useContext, useEffect, useTransition, type MouseEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/ui/components/button";
import { PageHeader } from "@/ui/kit/page-header";
import { ReadBoundary } from "../../../src/read-boundary";
import { FlowList, FlowDetail, flowTitle, type CatalogQuery } from "../../../src/flow-pages";
import { ConfigPage } from "../../../src/config-page";
import type { Catalog, Configuration } from "../../../src/catalog-types";
import type { ReadResult } from "../../../src/port";
import { studioUrl } from "../../../src/urls";
import { DetailTitleContext } from "./detail-context";
import Loading from "./[[...path]]/loading";

type Props = { projectId: string } & (
  | {
      section: "flows";
      root: string;
      enabled: boolean;
      resource?: string;
      result: ReadResult<Catalog>;
    }
  | { section: "config"; result: ReadResult<Configuration> }
);
export function CatalogScreen(props: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const setTitle = useContext(DetailTitleContext);
  const [pending, startTransition] = useTransition();
  const [navigating, startNavigation] = useTransition();
  const query: CatalogQuery = Object.fromEntries(
    ["q", "suite", "tag", "target", "tab"].flatMap((key) => {
      const value = params.get(key);
      return value ? [[key, value.slice(0, 256)]] : [];
    })
  );
  const onQuery = (value: CatalogQuery) => {
    const href = studioUrl(
      props.projectId,
      props.section === "flows" ? "flows" : "settings",
      props.section === "flows" ? props.resource : "config",
      value
    );
    window.history.replaceState(null, "", href);
  };
  const title =
    props.section === "config"
      ? "Config"
      : props.result.kind === "success"
        ? flowTitle(
            props.result.data.flows.find((flow) => flow.id === props.resource) ?? {
              id: "",
              key: "Flow",
              source: null,
              suite: "",
              definition: null,
              problem: null,
              history: [],
            }
          )
        : "Flow";
  useEffect(() => {
    setTitle(title);
  }, [setTitle, title]);
  const isList = props.section === "flows" && !props.resource;
  useEffect(() => {
    if (!isList) return;
    try {
      const saved = JSON.parse(
        sessionStorage.getItem(`studio-return:${props.projectId}`) ?? "null"
      );
      if (saved?.url !== location.pathname + location.search) return;
      const frame = requestAnimationFrame(() => {
        const link = [...document.querySelectorAll<HTMLAnchorElement>("main a")].find(
          (link) => link.getAttribute("href") === saved.href && link.getClientRects().length
        );
        link?.focus({ preventScroll: true });
        window.scrollTo(0, saved.scroll);
      });
      return () => cancelAnimationFrame(frame);
    } catch {
      /* Browser storage is optional. */
    }
  }, [isList, pathname, props.projectId]);
  function remember(event: MouseEvent<HTMLDivElement>) {
    if (
      !isList ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    )
      return;
    const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a");
    if (!anchor?.getAttribute("href")?.startsWith(`${studioUrl(props.projectId, "flows")}/`))
      return;
    try {
      sessionStorage.setItem(
        `studio-return:${props.projectId}`,
        JSON.stringify({
          url: location.pathname + location.search,
          href: anchor.getAttribute("href"),
          scroll: window.scrollY,
        })
      );
    } catch {
      /* Browser storage is optional. */
    }
    const href = anchor.getAttribute("href");
    if (href) {
      event.preventDefault();
      startNavigation(() => router.push(href));
    }
  }
  const retry = () => startTransition(() => router.refresh());
  const action = (
    <Button variant="ghost" size="sm" className="min-h-11" disabled={pending} onClick={retry}>
      {pending ? "Refreshing…" : "Refresh"}
    </Button>
  );
  const heading = (
    <PageHeader title={props.section === "config" ? "Config" : props.resource ? "Flow" : "Flows"} />
  );
  if (navigating) return <Loading />;
  return (
    <div onClickCapture={remember}>
      {props.section === "flows" ? (
        <ReadBoundary
          result={props.result}
          heading={heading}
          label="flows"
          pending={pending}
          onRetry={retry}
        >
          {(catalog, capturedAt, partial) =>
            props.resource ? (
              <FlowDetail
                root={props.root}
                enabled={props.enabled}
                action={action}
                projectId={props.projectId}
                flow={catalog.flows.find((flow) => flow.id === props.resource)}
                catalog={catalog}
                capturedAt={capturedAt}
                query={query}
                onQuery={onQuery}
              />
            ) : (
              <FlowList
                action={action}
                projectId={props.projectId}
                catalog={catalog}
                capturedAt={capturedAt}
                partial={partial}
                query={query}
                onQuery={onQuery}
              />
            )
          }
        </ReadBoundary>
      ) : (
        <ReadBoundary
          result={props.result}
          heading={heading}
          label="config"
          pending={pending}
          onRetry={retry}
        >
          {(config) => (
            <ConfigPage
              action={action}
              projectId={props.projectId}
              config={config}
              target={query.target ?? ""}
              onTarget={(target) => onQuery({ target })}
            />
          )}
        </ReadBoundary>
      )}
    </div>
  );
}
