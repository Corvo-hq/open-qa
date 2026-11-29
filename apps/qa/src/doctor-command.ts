import {
  CHECKS,
  environmentPresence,
  LOCAL_CAPABILITIES,
  type CheckId,
  type DoctorSummary,
} from "@corvo/qa-inspect/diagnostics";
import { saveDoctorSummary } from "./doctor-summary";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient } from "@libsql/client/http";
import { readInheritedLogin } from "@corvo/qa-agents";
import { jsonObjectSchema } from "@corvo/qa-engine/protocol";
import { GmailInbox } from "./vendor/gmail";
import { loadConsumerRegistry } from "./hooks/consumer";
import type { HookRegistry } from "./hooks/registry";
import { readLocalEnv } from "./adapters/local-env";
import { parseResourcePools } from "./adapters/resource-pools";
import { probeLeaseLock } from "./adapters/lease-transaction";
import { loadConfig } from "./flow-loader";
import { resolveSystems } from "./system-config";
import { localCommand, playwrightCli, type LocalCommand } from "./local-command";

export interface DoctorAdapters {
  registry?: HookRegistry;
  command?: LocalCommand;
  fetch?: typeof fetch;
  login?: () => Promise<unknown>;
  leaseLock?: () => Promise<void>;
  output?: (line: string) => void;
}
export async function doctorCommand(
  options: { root?: string; target?: string; save?: boolean },
  adapters: DoctorAdapters = {}
): Promise<number> {
  const root = resolve(options.root ?? ".qa");
  const output = adapters.output ?? console.log;
  const command = adapters.command ?? localCommand;
  const request = adapters.fetch ?? fetch;
  const project = options.save ? await loadConfig(root) : undefined;
  if (options.save && !project?.projectId)
    throw new Error("Set a persistent projectId before saving diagnostics");
  const checks = new Map<CheckId, DoctorSummary["checks"][number]>();
  function record(name: string, status: "passed" | "failed") {
    const id =
      (Object.keys(CHECKS) as CheckId[]).find((key) => CHECKS[key].label === name) ??
      (name === "Target DB (read-only)"
        ? "database"
        : name.startsWith("TELEGRAM_BOT_")
          ? "telegram"
          : name === "LiteLLM model list (no inference)"
            ? "models"
            : undefined);
    if (id)
      checks.set(id, {
        id,
        status: checks.get(id)?.status === "failed" ? "failed" : status,
        checkedAt: new Date().toISOString(),
      });
  }
  let failed = 0;
  const check = async (name: string, remedy: string, work: () => Promise<unknown>) => {
    try {
      if ((await work()) !== false) {
        output(`PASS ${name}`);
        record(name, "passed");
      }
    } catch (error) {
      failed++;
      record(name, "failed");
      output(`FAIL ${name}: ${error instanceof LocalConfigurationError ? error.message : remedy}`);
    }
  };
  await check("Claude Code installation", "Install Claude Code and ensure claude is on PATH.", () =>
    command("claude", ["--version"])
  );
  await check(
    "Lease file locking",
    "Install a util-linux-compatible flock supporting -x, -E and fractional -w on file descriptors; ensure it is on PATH.",
    adapters.leaseLock ?? probeLeaseLock
  );
  await check(
    "Claude Code subscription login",
    "Run claude to sign in or refresh your subscription login (at least 15 minutes remaining). macOS Keychain-only login is not supported yet.",
    adapters.login ??
      (() =>
        readInheritedLogin(
          process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
          15 * 60_000
        ))
  );
  await check(
    "Chromium",
    "Run open-qa setup; install Playwright OS dependencies if Chromium cannot launch.",
    async () => {
      const temporary = await mkdtemp(join(tmpdir(), "qa-browser-check-"));
      try {
        await command(process.execPath, [
          playwrightCli(),
          "screenshot",
          "--browser",
          "chromium",
          "about:blank",
          join(temporary, "probe.png"),
        ]);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }
  );
  let env: NodeJS.ProcessEnv | undefined;
  await check(
    "Local account pool",
    `Run open-qa setup, fill ${join(root, ".env.local")} with QA_RESOURCE_POOLS (or legacy QA_RESOURCES) JSON and set chmod 600.`,
    async () => {
      env = await localConfiguration(() => readLocalEnv(root));
      const pool = jsonObjectSchema.safeParse(JSON.parse(env.QA_RESOURCES ?? "{}"));
      if (!pool.success) throw new Error("Invalid pool");
      output(`INFO ${Object.keys(pool.data).length} configured exclusive resource(s)`);
      if (env.QA_RESOURCE_POOLS !== undefined) {
        const pools = await localConfiguration(async () =>
          parseResourcePools(env!.QA_RESOURCE_POOLS)
        );
        output(`INFO ${Object.keys(pools).length} configured resource kind(s)`);
      }
    }
  );
  await check(
    "Consumer hook registry",
    "Check hooks/registry.json, its module and factory exports; enable OPEN_QA_DEBUG=1 locally for the original error.",
    async () => {
      const registry = adapters.registry ?? (await loadConsumerRegistry(root, { env }));
      for (const message of registry.services.doctor?.(options.target) ?? []) output(message);
    }
  );
  await check(
    "Target",
    `Check ${join(root, "config.yaml")} targets, --target, network access and Cloudflare service token.`,
    async () => {
      const config = await localConfiguration(() => loadConfig(root));
      const name = options.target ?? "local";
      const target =
        config.targets && Object.hasOwn(config.targets, name) ? config.targets[name] : undefined;
      if (!target)
        throw new LocalConfigurationError(
          `Unknown target ${name}; available targets: ${Object.keys(config.targets ?? {}).join(", ") || "none"}. Configure ${join(root, "config.yaml")}`
        );
      if (target.systems?.db)
        await check(
          "Target DB (read-only)",
          "Check target.systems.db and the readonly DB resource in QA_RESOURCES; verify connectivity and token validity.",
          async () => {
            const db = resolveSystems(
              name === "prod" || target.prodSafeOnly
                ? "prod"
                : name === "local"
                  ? "dev"
                  : "staging",
              { db: target.systems!.db },
              env ?? {}
            )!.db!;
            const signal = AbortSignal.timeout(15_000);
            const client = createClient({
              url: db.url,
              authToken: db.token,
              fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
                request(input, { ...init, signal }),
            });
            try {
              await client.batch(["SELECT 1"], "read");
            } finally {
              client.close();
            }
          }
        );
      const headers: Record<string, string> = {};
      if (target.access) {
        if (
          !env?.QA_CF_ACCESS_CLIENT_ID ||
          !env.QA_CF_ACCESS_CLIENT_SECRET ||
          !target.url.startsWith("https:")
        )
          throw new Error("Missing Access credentials");
        headers["CF-Access-Client-Id"] = env.QA_CF_ACCESS_CLIENT_ID;
        headers["CF-Access-Client-Secret"] = env.QA_CF_ACCESS_CLIENT_SECRET;
        await check(
          "Cloudflare Access",
          "Verify the service token and Access policy for the selected target.",
          async () => {
            const anonymous = await request(target.url, {
              redirect: "manual",
              signal: AbortSignal.timeout(15_000),
            });
            await anonymous.body?.cancel();
            if (anonymous.status !== 302 && anonymous.status !== 403 && anonymous.status !== 401)
              throw new Error("Target is not protected by Access");
            await get(target.url, headers);
          }
        );
        return false;
      } else await get(target.url, headers);
    }
  );
  if (env) {
    await optional(
      "Gmail",
      ["QA_GMAIL_CLIENT_ID", "QA_GMAIL_CLIENT_SECRET", "QA_GMAIL_REFRESH_TOKEN"],
      async () => {
        const token = await new GmailInbox(
          {
            clientId: env!.QA_GMAIL_CLIENT_ID!,
            clientSecret: env!.QA_GMAIL_CLIENT_SECRET!,
            refreshToken: env!.QA_GMAIL_REFRESH_TOKEN!,
          },
          request
        ).authorize();
        if (typeof token !== "string" || !token) throw new Error("Missing Gmail access token");
        await get("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
          authorization: `Bearer ${token}`,
        });
      }
    );
    const bots = Object.keys(env).filter((key) => /^QA_TELEGRAM_BOT_\d+_TOKEN$/.test(key));
    for (const key of bots)
      await optional(key.replace("QA_", "").replace("_TOKEN", ""), [key], async () => {
        const response = await request(`https://api.telegram.org/bot${env![key]}/getMe`, {
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
        const body = (await response.json()) as { ok?: boolean };
        if (!response.ok || body.ok !== true) throw new Error("Bot token rejected");
      });
    if (!bots.length) output("SKIP Telegram: no QA_TELEGRAM_BOT_N_TOKEN configured");
    await optional(
      "LiteLLM model list (no inference)",
      ["QA_LITELLM_BASE_URL", "QA_LITELLM_API_KEY"],
      async () => {
        const base = new URL(env!.QA_LITELLM_BASE_URL!);
        if (base.protocol !== "https:" || base.username || base.password)
          throw new Error("LiteLLM requires HTTPS");
        base.pathname = base.pathname.replace(/\/v1\/?$/, "").replace(/\/$/, "") + "/model/info";
        base.search = "";
        base.hash = "";
        await get(base.href, { authorization: `Bearer ${env!.QA_LITELLM_API_KEY}` });
      }
    );
  }
  if (options.save) {
    try {
      await saveDoctorSummary(root, {
        schemaVersion: 1,
        source: "local-cli",
        projectId: project!.projectId!,
        target: options.target ?? "local",
        capturedAt: new Date().toISOString(),
        timeZone: project?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        presence: environmentPresence(env),
        checks: (Object.keys(CHECKS) as CheckId[]).map(
          (id) => checks.get(id) ?? { id, status: "not_checked", checkedAt: null }
        ),
        supported: LOCAL_CAPABILITIES,
      });
      output("Saved safe diagnostics to doctor-summary.json.");
    } catch {
      failed++;
      output(
        "FAIL Diagnostic summary: check the project configuration and summary file permissions."
      );
    }
  }
  output(`Doctor finished: ${failed} failed check(s). No model inference was requested.`);
  return failed ? 2 : 0;

  async function get(url: string, headers: Record<string, string>) {
    const response = await request(url, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("Endpoint is unavailable or requires authentication");
  }
  async function optional(name: string, keys: string[], work: () => Promise<unknown>) {
    if (!keys.some((key) => env![key])) {
      output(`SKIP ${name}: not configured`);
      return;
    }
    await check(name, `Check ${keys.join(", ")} in .env.local.`, async () => {
      if (!keys.every((key) => env![key])) throw new Error("Missing configuration");
      await work();
    });
  }
}

class LocalConfigurationError extends Error {}
async function localConfiguration<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw new LocalConfigurationError(
      error instanceof Error ? error.message : "Invalid local configuration"
    );
  }
}
