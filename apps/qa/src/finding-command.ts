import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { FileRunReader, findingDraft, type DraftFormat } from "@corvo/qa-inspect/server";

export interface IssueProvider {
  openIssue(repo: string, draft: { title: string; body: string }): Promise<string>;
}
export const githubProvider: IssueProvider = {
  async openIssue(repo, draft) {
    const result = spawnSync(
      "gh",
      ["issue", "create", "--repo", repo, "--title", draft.title, "--body-file", "-"],
      {
        input: draft.body,
        encoding: "utf8",
        timeout: 30000,
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    if (result.status !== 0)
      throw new Error(
        "GitHub issue creation did not return success. Check the repository before retrying."
      );
    return result.stdout.trim();
  },
};
async function confirm(repo: string) {
  if (!process.stdin.isTTY) throw new Error("Opening an issue requires interactive confirmation");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (
      (await prompt.question(`Open this issue in ${repo}? [y/N] `)).trim().toLowerCase() === "y"
    );
  } finally {
    prompt.close();
  }
}
export async function findingCommand(
  runId: string,
  options: {
    root: string;
    finding?: string;
    step?: string;
    actor?: string;
    format: DraftFormat;
    screenshots?: boolean;
    expected?: string;
    github?: string;
    reproduce?: string[];
    issueUrl?: string;
    artifactBase?: string;
  },
  provider: IssueProvider = githubProvider,
  approve = confirm
) {
  if (
    Boolean(options.finding) === Boolean(options.step) ||
    (options.finding && !/^[1-9]\d*$/.test(options.finding)) ||
    (options.actor && !options.step)
  )
    throw new Error("Select --finding <positive index> or --step <id> [--actor <name>]");
  if (options.github && (options.format !== "issue" || !/^[\w.-]+\/[\w.-]+$/.test(options.github)))
    throw new Error("--github requires an issue draft and an owner/repository");
  const run = await new FileRunReader(options.root).readRun(runId);
  if (options.github && !run.shareable)
    throw new Error("GitHub publication requires a passing artifact scan");
  const draft = findingDraft(
    run,
    options.finding
      ? { finding: Number(options.finding) }
      : { step: options.step!, actor: options.actor },
    options.format,
    options
  );
  const preview = options.github ? process.stderr : process.stdout;
  preview.write(
    options.format === "flow" ? draft.body : "# " + draft.markdownTitle + "\n\n" + draft.body
  );
  if (options.github)
    process.stderr.write("Review hostnames and paths for private links before sharing.\n");
  if (options.github && (await approve(options.github)))
    console.log(await provider.openIssue(options.github, { title: draft.title, body: draft.body }));
}
