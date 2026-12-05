import { performance } from "node:perf_hooks";
import type { JsonObject } from "@corvo/qa-engine/protocol";
import type { Page, Request } from "playwright";

export interface PageFailure {
  kind: "console" | "page_error" | "request_failed" | "http_error";
  message: string;
  url?: string;
  status?: number;
}
const MAX_ROWS = 150;
const MAX_STEPS = 64;

interface NetworkEntry {
  id: number;
  step?: string;
  redirectedFrom?: number;
  method: string;
  url: string;
  pathname: string;
  startedMs: number;
  durationMs?: number;
  status?: number;
  outcome: "pending" | "finished" | "failed";
}

export function diagnosticUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "[URL omitted]";
    const path = url.pathname
      .split("/")
      .map((part) =>
        /^[a-zA-Z0-9._-]{0,32}$/.test(part) && !/^[a-zA-Z0-9_-]{16,}$/.test(part)
          ? part
          : "[omitted]"
      )
      .join("/");
    return url.origin + path;
  } catch {
    return "[URL omitted]";
  }
}

function networkData(entry: NetworkEntry): JsonObject {
  const { pathname: _pathname, ...data } = entry;
  return { ...data };
}

export class PageDiagnostics {
  private readonly started = performance.now();
  private readonly groups = new Map<
    string | undefined,
    {
      step?: string;
      operations: JsonObject[];
      network: NetworkEntry[];
      messages: JsonObject[];
      dropped: number;
    }
  >();
  private readonly requests = new WeakMap<Request, NetworkEntry>();
  private sequence = 0;
  private droppedSteps = 0;

  private step?: string;
  private failures: PageFailure[] = [];
  private overflow = false;

  constructor(page: Page, step?: string) {
    this.start(step);
    page.on("request", (request) => {
      const url = request.url();
      const redirectedFrom = request.redirectedFrom();
      const parent = redirectedFrom ? this.requests.get(redirectedFrom)?.id : undefined;
      const entry: NetworkEntry = {
        id: ++this.sequence,
        ...(this.step !== undefined && { step: this.step }),
        ...(parent !== undefined && { redirectedFrom: parent }),
        method: /^[A-Z]{1,16}$/.test(request.method()) ? request.method() : "[omitted]",
        url: diagnosticUrl(url),
        pathname: URL.canParse(url) && url.length <= 4096 ? new URL(url).pathname : "",
        startedMs: this.elapsed(),
        outcome: "pending",
      };
      this.requests.set(request, entry);
      this.addRow("network", entry);
    });
    const finish = (request: Request, outcome: "finished" | "failed") => {
      const entry = this.requests.get(request);
      if (!entry) return;
      entry.durationMs = Math.max(0, this.elapsed() - entry.startedMs);
      entry.outcome = outcome;
    };
    page.on("requestfinished", (request) => finish(request, "finished"));
    page.on("requestfailed", (request) => finish(request, "failed"));
    page.on("response", (response) => {
      const entry = this.requests.get(response.request());
      if (entry) entry.status = response.status();
    });
    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "assert")
        this.add({ kind: "console", message: message.text() });
    });
    page.on("pageerror", (error) => this.add({ kind: "page_error", message: error.message }));
    page.on("requestfailed", (request) =>
      this.add({
        kind: "request_failed",
        url: request.url(),
        message: request.failure()?.errorText.match(/net::ERR_[A-Z_]+/)?.[0] ?? "Request failed",
      })
    );
    page.on("response", (response) => {
      if (response.status() >= 400)
        this.add({
          kind: "http_error",
          url: response.url(),
          status: response.status(),
          message: `HTTP ${response.status()}`,
        });
    });
  }
  start(step?: string) {
    this.step = step;
    if (!this.groups.has(step)) {
      if (this.groups.size >= MAX_STEPS) {
        this.groups.delete(this.groups.keys().next().value);
        this.droppedSteps++;
      }
      this.groups.set(step, { step, operations: [], network: [], messages: [], dropped: 0 });
    }
    this.failures = [];
    this.overflow = false;
  }
  read(step?: string) {
    if (step !== undefined && step !== this.step) return undefined;
    return { failures: [...this.failures], overflow: this.overflow };
  }
  elapsed() {
    return Math.round(performance.now() - this.started);
  }
  recordOperation(operation: JsonObject) {
    this.addRow("operations", {
      ...operation,
      ...(this.step !== undefined && { step: this.step }),
    });
  }
  private selectedGroups(scope: "step" | "view") {
    const current = this.groups.get(this.step);
    return scope === "view" ? [...this.groups.values()] : current ? [current] : [];
  }
  trace(operation: string, outcome: string, scope: "step" | "view") {
    const groups = this.selectedGroups(scope);
    const operations = groups.flatMap((group) => group.operations);
    const matching = operations.filter(
      (row) => row.operation === operation && row.outcome === outcome
    );
    return {
      matched: matching.at(-1) ?? null,
      last: operations.at(-1) ?? null,
      dropped: groups.reduce((count, group) => count + group.dropped, 0),
    };
  }
  network(method: string, pathname: string, status: number, scope: "step" | "view") {
    const groups = this.selectedGroups(scope);
    const matches = groups.flatMap((group) =>
      group.network.filter((item) => item.method === method && item.pathname === pathname)
    );
    return {
      matched: matches.filter((item) => item.status === status).at(-1)?.id ?? null,
      requests: matches.slice(-12).map(networkData),
      dropped: groups.reduce((count, group) => count + group.dropped, 0),
    };
  }
  documents(droppedViews: number) {
    return [...this.groups.values()].map(({ step, operations, network, messages, dropped }) => ({
      step,
      evidence: {
        schemaVersion: 1,
        format: "open-qa-browser-diagnostics",
        timeUnit: "milliseconds-since-view-open",
        operations,
        requests: network.map(networkData),
        messages,
        retention: {
          rowsPerCategory: MAX_ROWS,
          stepsPerView: MAX_STEPS,
          dropped,
          droppedSteps: this.droppedSteps,
          droppedViews,
        },
      },
    }));
  }
  private addRow<K extends "operations" | "network" | "messages">(
    category: K,
    entry: NonNullable<ReturnType<typeof this.groups.get>>[K][number]
  ) {
    const group = this.groups.get(this.step);
    if (!group) return;
    const rows = group[category] as (typeof entry)[];
    if (rows.length >= MAX_ROWS) {
      rows.shift();
      group.dropped++;
    }
    rows.push(entry);
  }
  private add(failure: PageFailure) {
    if (failure.kind === "console" || failure.kind === "page_error")
      this.addRow("messages", {
        kind: failure.kind,
        message: failure.message.length <= 1000 ? failure.message : "[Overlong message omitted]",
        timeMs: this.elapsed(),
      });
    if (this.failures.length >= 1000) {
      this.overflow = true;
      return;
    }
    // Omit overlong values whole: truncating before redaction can expose part of a secret.
    this.failures.push({
      ...failure,
      message:
        failure.message.length > 16000 ? "Diagnostic message omitted: too long" : failure.message,
      ...(failure.url && { url: failure.url.length > 16000 ? "[URL omitted]" : failure.url }),
    });
  }
}
