import { runCommand } from "./run-command";
import { studioRevision, type Review } from "./studio-review";

const controller = new AbortController();
const cancel = () => controller.abort(new Error("Studio canceled this run"));
process.once("disconnect", cancel);
type Start = { root: string; path: string; runId: string; review: Review; accepted: boolean };
process.once("message", async (start: Start) => {
  process.on("message", (message) => {
    if (message === "stop") cancel();
  });
  let estimate = "";
  try {
    process.exitCode = await runCommand(
      start.path,
      { root: start.root, target: start.review.target, retries: 0 },
      {
        signal: controller.signal,
        interactive: true,
        output: (line) => {
          if (line.startsWith("Estimate ")) estimate = line;
        },
        confirm: async (message) =>
          start.accepted &&
          message === start.review.prompt &&
          estimate === start.review.estimate[0],
        studio: {
          runId: start.runId,
          verify: (config, doc) => {
            if (studioRevision(config, doc) !== start.review.revision)
              throw new Error("Review changed");
          },
          created: () => process.send?.("running"),
          saved: () => process.send?.("saved"),
        },
      }
    );
  } catch {
    process.exitCode = 2;
  } finally {
    if (process.connected) process.disconnect();
  }
});
