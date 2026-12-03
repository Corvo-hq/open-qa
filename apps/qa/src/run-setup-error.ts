export const setupReasons = {
  "unsupported-surface":
    "This flow uses an unsupported local view surface. Choose web, Telegram, Discord or email.",
  "access-credentials":
    "Configure the Cloudflare Access client ID and client secret in the project’s .env.local file.",
  "access-https": "Configure an HTTPS URL for this Cloudflare Access environment.",
  "review-changed": "The configuration or estimate changed. Review the flow again before starting.",
  configuration:
    "Check the flow, environment and systems configuration. Run open-qa doctor for details.",
} as const;

export class RunSetupError extends Error {
  constructor(
    readonly code: keyof typeof setupReasons,
    detail: string,
    options?: ErrorOptions
  ) {
    super(detail, options);
  }
}
