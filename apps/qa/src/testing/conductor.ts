import { LocalHostExecutor } from "../local-host-executor";
const stage = await new LocalHostExecutor().provision({
  runId: "conductor-interrupted",
  placement: "local-host",
  actors: ["alice"],
});
process.send?.({ pid: stage.pid, directory: stage.directory });
