/** The fields of a React Query result that decide what a data block shows. */
export interface QueryLike<T> {
  data: T | undefined;
  status: "pending" | "error" | "success";
  fetchStatus: "fetching" | "paused" | "idle";
  error: unknown;
  /** When the data last loaded; 0 before it ever has. */
  dataUpdatedAt: number;
  /** An infinite list's next page failed; the rows it has stay. */
  isFetchNextPageError?: boolean;
  refetch: () => unknown;
}

export type BoundaryState<Failure> =
  | { kind: "loading" }
  | { kind: "failed"; failure: Failure }
  | { kind: "empty"; filtered: boolean; stale: Failure | null }
  | { kind: "content"; stale: Failure | null; moreFailed: boolean };

/**
 * Which of the UX-14 screens a data block shows. A failed or paused load is
 * never empty; a failed refresh keeps what loaded (`stale`), and so does a
 * failed next page (`moreFailed`). A signed-out or offline page keeps its
 * data too: the shell's strip says so.
 */
export function boundaryState<T, Failure>({
  failureOf,
  offlineFailure,
  status,
  fetchStatus,
  data,
  error,
  isFetchNextPageError = false,
  online,
  isEmpty,
  filtered = false,
}: Pick<QueryLike<T>, "status" | "fetchStatus" | "data" | "error" | "isFetchNextPageError"> & {
  online: boolean;
  failureOf: (error: unknown, online: boolean) => Failure;
  offlineFailure: Failure;
  isEmpty?: (data: T) => boolean;
  /** Something other than the default view is chosen (a tab, a filter). */
  filtered?: boolean;
}): BoundaryState<Failure> {
  if (data === undefined) {
    if (status === "error") {
      return { kind: "failed", failure: failureOf(error, online) };
    }
    // React Query pauses a query that starts with no network.
    if (fetchStatus === "paused") {
      return { kind: "failed", failure: offlineFailure };
    }
    return { kind: "loading" };
  }
  const refreshFailed = status === "error" && !isFetchNextPageError;
  const stale = refreshFailed ? failureOf(error, online) : null;
  if (isEmpty?.(data)) return { kind: "empty", filtered, stale };
  return { kind: "content", stale, moreFailed: isFetchNextPageError };
}

/**
 * Two queries a block needs together as one: it has data once both have,
 * fails when either fails with nothing to show, and is as old as the older.
 */
export function combineQueries<A, B>(a: QueryLike<A>, b: QueryLike<B>): QueryLike<[A, B]> {
  const queries = [a, b];
  const errored = (q: QueryLike<unknown>) => q.status === "error";
  const failedEmpty = queries.find((q) => errored(q) && q.data === undefined);
  const failedRefresh = queries.find(
    (q) => errored(q) && q.data !== undefined && !q.isFetchNextPageError
  );
  const failedPage = queries.find((q) => errored(q) && q.isFetchNextPageError);
  const failed = failedEmpty ?? failedRefresh ?? failedPage;
  const both =
    a.data === undefined || b.data === undefined ? undefined : ([a.data, b.data] as [A, B]);
  return {
    data: both,
    status: failedEmpty ? "error" : both === undefined ? "pending" : failed ? "error" : "success",
    fetchStatus:
      a.fetchStatus === "paused" || b.fetchStatus === "paused"
        ? "paused"
        : a.fetchStatus === "fetching" || b.fetchStatus === "fetching"
          ? "fetching"
          : "idle",
    error: failed?.error ?? null,
    dataUpdatedAt: Math.min(a.dataUpdatedAt, b.dataUpdatedAt),
    isFetchNextPageError: failed !== undefined && failed === failedPage,
    refetch: () => Promise.all([a.refetch(), b.refetch()]),
  };
}
