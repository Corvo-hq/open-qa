import type { ReactNode } from "react";
import type { BoundaryState } from "../lib/query-view";
import { StillLoading } from "./skeleton";

export function QueryBoundary<T, Failure>({
  state,
  data,
  skeleton,
  failed,
  stale,
  empty,
  filteredEmpty,
  className,
  children,
}: {
  state: BoundaryState<Failure>;
  data: T | undefined;
  skeleton: ReactNode;
  failed: (failure: Failure) => ReactNode;
  stale?: ReactNode;
  empty?: ReactNode;
  filteredEmpty?: ReactNode;
  className?: string;
  children: (data: T, view: { moreFailed: boolean }) => ReactNode;
}) {
  switch (state.kind) {
    case "loading":
      return (
        <div aria-busy="true" className={className}>
          {skeleton}
          <StillLoading />
        </div>
      );
    case "failed":
      return failed(state.failure);
    case "empty":
      return (
        <>
          {stale}
          {state.filtered ? (filteredEmpty ?? empty) : empty}
        </>
      );
    case "content":
      return (
        <>
          {stale}
          {children(data as T, { moreFailed: state.moreFailed })}
        </>
      );
  }
}
