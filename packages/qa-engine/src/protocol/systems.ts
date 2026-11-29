import { z } from "zod";

export const systemToolNames = {
  db: "db_query",
  logs: "logs_query",
  github: "github_read",
  http: "http_request",
} as const;
const token = z.string().min(3).max(4096);
export const systemConfigSchema = z.strictObject({
  target: z.enum(["dev", "staging", "prod"]),
  db: z
    .strictObject({
      url: z.url().refine((value) => {
        const url = new URL(value);
        return (
          ["libsql:", "https:"].includes(url.protocol) &&
          !!url.hostname &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          ["", "/"].includes(url.pathname)
        );
      }),
      token,
    })
    .optional(),
  logs: z
    .strictObject({
      project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
      accessToken: token,
    })
    .optional(),
  github: z
    .strictObject({
      repos: z.array(z.string().regex(/^[a-zA-Z0-9_-][\w.-]*\/[a-zA-Z0-9_-][\w.-]*$/)).min(1),
      token,
    })
    .optional(),
  secrets: z.record(z.string(), token).optional(),
});
export type SystemConfig = z.infer<typeof systemConfigSchema>;
