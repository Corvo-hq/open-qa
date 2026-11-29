// A fenced adapter retains the claim for quarantine/recovery. Cleanup may still
// finish disposing the stage without treating the expected stale release as a fault.
export class StaleLeaseError extends Error {
  constructor() {
    super("Stale lease owner or fencing token");
    this.name = "StaleLeaseError";
  }
}
