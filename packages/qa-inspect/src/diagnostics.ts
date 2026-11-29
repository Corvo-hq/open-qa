import { z } from "zod";

export const PRESENCE_KEYS = [
  "QA_RESOURCE_POOLS",
  "QA_RESOURCES",
  "QA_CF_ACCESS_CLIENT_ID",
  "QA_CF_ACCESS_CLIENT_SECRET",
  "QA_GMAIL_CLIENT_ID",
  "QA_GMAIL_CLIENT_SECRET",
  "QA_GMAIL_REFRESH_TOKEN",
  "QA_LITELLM_BASE_URL",
  "QA_LITELLM_API_KEY",
] as const;
export const CHECKS = {
  runtime: {
    label: "Claude Code installation",
    remedy: "Install Claude Code and ensure it is on PATH.",
  },
  locking: { label: "Lease file locking", remedy: "Install a util-linux-compatible flock." },
  login: {
    label: "Claude Code subscription login",
    remedy: "Sign in with Claude Code and refresh the subscription login.",
  },
  browser: {
    label: "Chromium",
    remedy: "Run open-qa setup and install the browser dependencies.",
  },
  accounts: {
    label: "Local account pool",
    remedy: "Check the private local QA account configuration.",
  },
  registry: {
    label: "Consumer hook registry",
    remedy: "Check hooks/registry.json and its module and factory exports.",
  },
  target: { label: "Target", remedy: "Check the selected target configuration and connectivity." },
  database: {
    label: "Target database",
    remedy: "Check the read-only database configuration and connectivity.",
  },
  access: { label: "Cloudflare Access", remedy: "Check the service token and Access policy." },
  gmail: { label: "Gmail", remedy: "Check the QA Gmail configuration and authorization." },
  telegram: { label: "Telegram", remedy: "Check the QA bot configuration and authorization." },
  models: { label: "LiteLLM model list", remedy: "Check the model endpoint and QA authorization." },
} as const;
export type CheckId = keyof typeof CHECKS;
export type Presence = "set" | "missing" | "unknown";
export function environmentPresence(env?: Readonly<Record<string, string | undefined>>) {
  return PRESENCE_KEYS.map((key) => ({
    key,
    state: env ? (env[key] ? ("set" as const) : ("missing" as const)) : ("unknown" as const),
  }));
}
const timestamp = z.string().datetime();
const checkSchema = z
  .object({
    id: z.enum(Object.keys(CHECKS) as [CheckId, ...CheckId[]]),
    status: z.enum(["passed", "failed", "not_checked"]),
    checkedAt: timestamp.nullable(),
  })
  .strip();
export const doctorSummarySchema = z
  .object({
    schemaVersion: z.literal(1),
    source: z.literal("local-cli"),
    projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
    target: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
    capturedAt: timestamp,
    timeZone: z
      .string()
      .max(100)
      .refine((value) => {
        try {
          new Intl.DateTimeFormat("en", { timeZone: value });
          return true;
        } catch {
          return false;
        }
      }),
    presence: z
      .array(
        z
          .object({ key: z.enum(PRESENCE_KEYS), state: z.enum(["set", "missing", "unknown"]) })
          .strip()
      )
      .max(PRESENCE_KEYS.length),
    checks: z.array(checkSchema).max(Object.keys(CHECKS).length),
    supported: z
      .object({
        runtimes: z.tuple([z.literal("claude-code"), z.literal("codex")]),
        modelAccess: z.literal("login"),
        stage: z.literal("local-host"),
        views: z.tuple([
          z.literal("web"),
          z.literal("telegram"),
          z.literal("discord"),
          z.literal("email"),
        ]),
        recording: z.tuple([z.literal("rrweb")]),
        desktop: z.literal(false),
      })
      .strip(),
  })
  .strip()
  .superRefine((value, context) => {
    if (
      new Set(value.presence.map((item) => item.key)).size !== value.presence.length ||
      new Set(value.checks.map((item) => item.id)).size !== value.checks.length ||
      value.checks.some((item) => (item.status === "not_checked") !== (item.checkedAt === null))
    )
      context.addIssue({ code: "custom", message: "Invalid diagnostic entries" });
  });
export type DoctorSummary = z.infer<typeof doctorSummarySchema>;
export const LOCAL_CAPABILITIES: DoctorSummary["supported"] = {
  runtimes: ["claude-code", "codex"],
  modelAccess: "login",
  stage: "local-host",
  views: ["web", "telegram", "discord", "email"],
  recording: ["rrweb"],
  desktop: false,
};
