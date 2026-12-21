import type { QA_STATUS } from "@corvo/qa-inspect/vocabulary";

/**
 * The Resources page's read contract. It carries safe identifiers only: resource IDs,
 * kinds, run IDs and actors, each passed through the run's secret masking. Resource values
 * (passwords, tokens, OTP seeds, session state) and Secret Manager references never enter it.
 * Every state is decided on the server from recorded lease data and the reader's clock.
 */
export const RESOURCE_STATES = [
  /** No lock or claim is held. */
  "available",
  /** Held by a run and not past its recorded expiry. */
  "leased",
  /** Past its recorded expiry but still held: freed on the next local acquire, or quarantined. */
  "expired",
  /** Held by a process on this machine that has exited without releasing it. */
  "orphaned",
  /** A database lease that expired and was quarantined; it needs manual recovery. */
  "quarantined",
  /** A lock exists, but its owner could not be read (an interrupted acquisition). */
  "unknown",
] as const;
export type ResourceState = (typeof RESOURCE_STATES)[number];

/** Local locks only: whether the process that took the lock is still running. */
export const HOLDER_PROCESSES = ["running", "exited", "other-host", "unknown"] as const;

export type RunRef = {
  /** Masked text for display. */
  runId: string;
  /** Set only when the run is recorded here and its ID needed no masking, so a link is safe. */
  linkId: string | null;
};
export type ResourceHolder = {
  /** Null when the lock names no run. */
  run: RunRef | null;
  /** This machine's run store has a readable record of the run. */
  recorded: boolean;
  actor: string | null;
  expiresAt: number | null;
  process: (typeof HOLDER_PROCESSES)[number] | null;
  /** Another name holds the same account, such as a second project on this machine. */
  heldAs: string | null;
};

export type ResourceHealth = {
  /** Recorded runs that leased this resource, among the scanned history. */
  runs: number;
  last: { run: RunRef; startedAt: number; status: keyof typeof QA_STATUS } | null;
  lastPassedAt: number | null;
  /** Most recent runs with this resource that failed in a row. */
  failedInARow: number;
};

export type ResourceRow = {
  id: string;
  state: ResourceState;
  holder: ResourceHolder | null;
  health: ResourceHealth;
};
export type ResourcePool = {
  kind: string;
  total: number;
  /** Held by a run: leased, expired, orphaned, quarantined or unknown. */
  inUse: number;
  /** Expired, orphaned, quarantined or unknown: holders that need a look. */
  attention: number;
  resources: ResourceRow[];
};
export const INVENTORY_STATES = [
  "available",
  "not-configured",
  "not-private",
  "invalid",
  "unavailable",
  "locks-unreadable",
] as const;
/** The saved `doctor` check of the whole local pool; no check of a single account exists. */
export const POOL_CHECK_STATES = ["passed", "failed", "not-checked", "unreadable"] as const;
export type PoolCheck = {
  status: (typeof POOL_CHECK_STATES)[number];
  checkedAt: string | null;
};
export type Inventory = {
  source: "local" | "database";
  state: (typeof INVENTORY_STATES)[number];
  pools: ResourcePool[];
  /** The source has more resources than one read returns. */
  truncated: boolean;
  /** Null for a source that `doctor` does not check. */
  check: PoolCheck | null;
};

/** A run that holds something a waiting run asked for. It may be in the way, or may not. */
export type WaitHolder = {
  /** Null when a lock names no run. */
  run: RunRef | null;
  recorded: boolean;
  state: ResourceState;
  resources: string[];
  /** When the first of these resources expires. */
  expiresAt: number | null;
};
/** What a waiting run asked for from one pool, or one named resource. */
export type WaitNeed = {
  kind: string;
  resource: string | null;
  count: number;
  requests: { actor: string; step: string | null; count: number }[];
  /** Null when the pools could not be read. */
  pool: { free: number; total: number } | null;
};
export type WaitingRun = {
  run: RunRef;
  /** Where the run is recorded, and so which pools it waits for. */
  source: Inventory["source"];
  flow: string;
  since: number;
  /** Null for a log written before runs recorded what they wait for. */
  needs: WaitNeed[] | null;
  /**
   * Every other run that holds something from the pools and names in `needs`, once each and
   * first expiry first. Studio does not work out which of them the lease is really held up by.
   */
  holders: WaitHolder[];
  moreHolders: number;
};

export const BUDGET_SCOPES = ["run", "T1", "T2", "T3", "T4", "batch"] as const;
/** A configured cost limit; `usd` is null when it is not set. */
export type BudgetLimit = { scope: (typeof BUDGET_SCOPES)[number]; usd: number | null };
/** Whether a part that also comes from the QA database could be read there. */
export const DATABASE_STATES = ["not-configured", "available", "unavailable"] as const;
export type Spend = {
  runs: number;
  /** Sum of the metered cost that runs have recorded so far. */
  meteredUsd: number;
  meteredRuns: number;
  /** Runs whose metered cost was only partly priced; their cost is not zero. */
  costUnknownRuns: number;
  /** Runs that recorded usage without a metered cost, such as subscription login. */
  unmeteredRuns: number;
  /** Runs without recorded usage: unfinished, or from older CLIs. */
  noUsageRuns: number;
  /** Runs the conductor stopped at a budget limit. */
  stoppedAtBudget: number;
  actions: number;
  minutes: number;
};
export type Budget = Spend & {
  days: number;
  since: number;
  /** Where the counted runs come from; a run in both stores counts once, as local. */
  sources: {
    local: number;
    database: { state: (typeof DATABASE_STATES)[number]; runs: number };
  };
  limits: BudgetLimit[];
};

export type Resources = {
  timeZone: string;
  inventories: Inventory[];
  history: { scanned: number; limit: number; skipped: number };
  /** Newest first. */
  waiting: {
    runs: WaitingRun[];
    more: number;
    /** Waiting runs in the database whose record could not be understood. */
    unread: number;
    database: { state: (typeof DATABASE_STATES)[number] };
  };
  budget: Budget;
};
