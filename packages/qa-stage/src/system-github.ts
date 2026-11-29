import { z } from "zod";
import type { SurfaceAdapter } from "./surface-adapter";
import {
  checked,
  conditionContext,
  invalidSystemExpectation,
  readJson,
  requestSignal,
  systemOutput,
  fullEvidence,
  type Fetcher,
} from "./system-common";

const input = z.strictObject({
  repo: z.string().regex(/^[a-zA-Z0-9_-][\w.-]*\/[a-zA-Z0-9_-][\w.-]*$/),
  kind: z.enum(["pr", "issue", "check"]),
  number: z.number().int().positive().optional(),
  ref: z
    .string()
    .regex(/^[a-zA-Z0-9._/-]+$/)
    .refine((value) => value !== "." && value !== "..")
    .optional(),
});
export function githubSurface(
  config: { repos: string[]; token: string },
  fetcher: Fetcher = fetch
): SurfaceAdapter {
  const read = async (raw: unknown, signal?: AbortSignal) => {
    const args = input.parse(raw);
    if (!config.repos.includes(args.repo)) throw new Error("GitHub repository is not allowed");
    if (args.kind === "check" && !args.ref) throw new Error("Check reads require a commit ref");
    const path =
      args.kind === "check"
        ? `commits/${encodeURIComponent(args.ref!)}/check-runs?per_page=30`
        : `${args.kind === "pr" ? "pulls" : "issues"}${args.number ? `/${args.number}` : "?state=all&per_page=30"}`;
    const response = await fetcher(`https://api.github.com/repos/${args.repo}/${path}`, {
      method: "GET",
      redirect: "error",
      signal: requestSignal(signal),
      headers: {
        authorization: `Bearer ${config.token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
    });
    const data = await readJson(response);
    return fullEvidence(
      { result: data, hasMore: /rel="next"/.test(response.headers.get("link") ?? "") },
      [config.token]
    );
  };
  return {
    name: "github",
    expectPollIntervalMs: 5000,
    tools: [
      {
        name: "github_read",
        description: "Read PRs, issues or checks in QA repositories",
        scope: "actor",
        inputSchema: input,
        execute: async (args, context) => systemOutput(await read(args, context.signal)),
      },
    ],
    expect: async (request, context) => {
      const parsed = z
        .strictObject({
          ...conditionContext,
          type: z.literal("github.pr"),
          repo: input.shape.repo,
          title_contains: z.string().optional(),
          state: z.enum(["open", "closed", "merged"]).optional(),
        })
        .safeParse(request.condition);
      if (!parsed.success) return invalidSystemExpectation();
      const data = await read({ repo: parsed.data.repo, kind: "pr" }, context.signal);
      const prs = z
        .array(z.object({ title: z.string(), state: z.string(), merged_at: z.string().nullable() }))
        .parse(data.result);
      return checked(
        prs.some(
          (pr) =>
            (!parsed.data.title_contains || pr.title.includes(parsed.data.title_contains)) &&
            (!parsed.data.state ||
              (parsed.data.state === "merged" ? !!pr.merged_at : pr.state === parsed.data.state))
        ),
        data
      );
    },
  };
}
