/**
 * The Resources page's read contract. It carries safe identifiers only: resource IDs,
 * kinds, run IDs and actors, each passed through the run's secret masking. Resource values
 * (passwords, tokens, OTP seeds, session state) and Secret Manager references never enter it.
 * Every state is decided on the server from recorded lease data and the reader's clock.
 */
export type ResourceState =
  /** No lock or claim is held. */
  | "available"
  /** Held by a run and not past its recorded expiry. */
  | "leased"
  /** Past its recorded expiry but still held: freed on the next local acquire, or quarantined. */
  | "expired"
  /** Held by a process on this machine that has exited without releasing it. */
  | "orphaned"
  /** A database lease that expired and was quarantined; it needs manual recovery. */
  | "quarantined"
  /** A lock exists, but its owner could not be read (an interrupted acquisition). */
  | "unknown";

export type ResourceHolder = {
  runId: string | null;
  /** The holder is a run recorded in this project, so Studio can link to it. */
  inProject: boolean;
  actor: string | null;
  leaseId: string | null;
  acquiredAt: number | null;
  expiresAt: number | null;
  /** Local locks only: whether the process that took the lock is still running. */
  process: "running" | "exited" | "other-host" | "unknown" | null;
  /** Another name holds the same account, such as a second project on this machine. */
  heldAs: string | null;
};

export type RunMention = { runId: string; startedAt: number };
export type ResourceHealth = {
  /** Recorded runs that leased this resource, among the scanned history. */
  runs: number;
  last: (RunMention & { status: string; word: string; tone: string }) | null;
  lastPassed: RunMention | null;
  lastFailed: RunMention | null;
  /** Most recent runs with this resource that failed in a row. */
  failedInARow: number;
};

export type ResourceRow = {
  id: string;
  kind: string;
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
export type Inventory = {
  source: "local" | "database";
  state:
    | "available"
    | "not-configured"
    | "not-private"
    | "invalid"
    | "unavailable"
    | "locks-unreadable";
  pools: ResourcePool[];
  /** The clock that decided expiry: this machine, or the database. */
  checkedAt: string;
};

export type WaitingRun = { runId: string; flow: string; startedAt: number };

export type BudgetLimit = { label: string; value: string | null; source: string };
export type Budget = {
  days: number;
  since: number;
  runs: number;
  /** Sum of metered cost recorded by finished runs. */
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
  limits: BudgetLimit[];
};

export type Resources = {
  timeZone: string;
  inventories: Inventory[];
  history: { scanned: number; limit: number; skipped: number };
  waiting: WaitingRun[];
  budget: Budget;
};
