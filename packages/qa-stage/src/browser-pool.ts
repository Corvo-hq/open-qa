import { chromium, type Browser, type BrowserContext } from "playwright";
import type { PageConfig } from "./page-policy";

export const BROWSER_ENVIRONMENT_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "DISPLAY",
  "XAUTHORITY",
  "LANG",
  "LD_LIBRARY_PATH",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "WAYLAND_DISPLAY",
] as const;

export type BrowserCloseReason = "browser_disconnected" | "context_close_timeout";
export interface BrowserLease {
  browser: Browser;
  isAvailable(): boolean;
  release(): Promise<void>;
  closeContext(context: BrowserContext, timeoutMs: number): Promise<void>;
}
interface Slot {
  launch: Promise<Browser>;
  leases: number;
  timer?: NodeJS.Timeout;
  closing?: Promise<void>;
  reason?: BrowserCloseReason;
}

// Count reservations before awaiting launch, including views still creating a context.
export class BrowserPool {
  private readonly slots = new Map<string | symbol, Slot>();
  private readonly draining = new Set<Promise<void>>();
  constructor(
    private readonly disconnected: (browser: Browser, reason: BrowserCloseReason) => void,
    private readonly flushPeers: (browser: Browser, closing: BrowserContext) => Promise<void>
  ) {}

  async acquire(
    actor: string,
    isolation: NonNullable<PageConfig["isolation"]>,
    config: PageConfig
  ): Promise<BrowserLease> {
    const env: Record<string, string> = {};
    for (const name of BROWSER_ENVIRONMENT_KEYS) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    const options = { headless: !config.headed, timeout: config.timeoutMs, env };
    const key = isolation === "process" ? Symbol() : JSON.stringify([actor, "chromium", options]);
    let slot = this.slots.get(key);
    if (!slot) {
      const fresh: Slot = { launch: chromium.launch(options), leases: 0 };
      this.slots.set(key, fresh);
      void fresh.launch.then(
        (browser) => {
          const lost = () => {
            this.remove(key, fresh);
            this.disconnected(browser, fresh.reason ?? "browser_disconnected");
          };
          browser.once("disconnected", lost);
          if (!browser.isConnected()) lost();
        },
        () => this.remove(key, fresh)
      );
      slot = fresh;
    }
    clearTimeout(slot.timer);
    slot.leases++;
    const browser = await slot.launch;
    return {
      browser,
      isAvailable: () => this.slots.get(key) === slot && browser.isConnected(),
      release: async () => {
        slot.leases--;
        if (slot.leases > 0 || this.slots.get(key) !== slot) return;
        if (isolation === "process") await this.stop(key, slot);
        else
          slot.timer = setTimeout(
            () => void this.stop(key, slot).catch(() => {}),
            config.browserIdleMs ?? 10000
          ).unref();
      },
      closeContext: async (context, timeoutMs) => {
        let timer: NodeJS.Timeout | undefined;
        try {
          const timedOut = await new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), timeoutMs);
            void context.close().then(
              () => resolve(false),
              () => {
                // A transport error can precede the disconnect event. If the
                // context stays live, retain the reservation until the deadline.
                if (!browser.contexts().includes(context)) resolve(false);
              }
            );
          });
          if (timedOut && browser.isConnected() && browser.contexts().includes(context)) {
            slot.reason = "context_close_timeout";
            await this.stop(key, slot, context);
          }
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }
  private remove(key: string | symbol, slot: Slot) {
    clearTimeout(slot.timer);
    if (this.slots.get(key) === slot) this.slots.delete(key);
  }
  private stop(key: string | symbol, slot: Slot, closingContext?: BrowserContext) {
    this.remove(key, slot);
    if (!slot.closing) {
      const closing = slot.launch.then(async (browser) => {
        let deadline: NodeJS.Timeout | undefined;
        try {
          if (closingContext)
            await Promise.race([
              this.flushPeers(browser, closingContext),
              new Promise<void>((resolve) => {
                deadline = setTimeout(resolve, 1500);
              }),
            ]);
        } finally {
          clearTimeout(deadline);
          // Playwright owns this local launch and force-kills it if graceful close times out.
          await browser.close();
        }
      });
      this.draining.add(closing);
      slot.closing = closing.finally(() => this.draining.delete(closing));
    }
    return slot.closing;
  }
  async close() {
    await Promise.all(
      [...this.slots].map(([key, slot]) => this.stop(key, slot)).concat([...this.draining])
    );
  }
}
