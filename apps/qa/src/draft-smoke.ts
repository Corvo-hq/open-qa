import { pathToFileURL } from "node:url";
/** Opt-in only. No credential resolution, gh, stage or runtime imports before the gate. */
export async function draftSmoke(
  env: NodeJS.ProcessEnv = process.env,
  args = process.argv.slice(2),
  run?: (args: string[]) => Promise<void>
) {
  if (env.QA_DRAFT_SMOKE !== "1") {
    console.log(
      "Skipped: set QA_DRAFT_SMOKE=1 to generate a real-model draft (team credentials required)."
    );
    return;
  }
  if (!args.includes("--issue") || !args.includes("--model"))
    throw new Error("Smoke requires --issue and --model; other options match pnpm qa draft");
  if (run) return run(args);
  const { createCli } = await import("./cli-program");
  await createCli().parseAsync(["node", "open-qa", "draft", ...args]);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await draftSmoke();
}
