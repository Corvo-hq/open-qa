import type { Page } from "playwright";

export interface PageFailure {
  kind: "console" | "page_error" | "request_failed" | "http_error";
  message: string;
  url?: string;
  status?: number;
}
export class PageDiagnostics {
  private step?: string;
  private failures: PageFailure[] = [];
  private overflow = false;

  constructor(page: Page, step?: string) {
    this.step = step;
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
    this.failures = [];
    this.overflow = false;
  }
  read(step?: string) {
    if (step !== undefined && step !== this.step) return undefined;
    return { failures: [...this.failures], overflow: this.overflow };
  }
  private add(failure: PageFailure) {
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
