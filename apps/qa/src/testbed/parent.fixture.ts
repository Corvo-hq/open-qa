import { startTestbed } from "../../testbed/server";
import { startTestStage } from "./stage";

const site = await startTestbed();
const stage = await startTestStage(site.origin);
await stage.client.openView({ actor: "alice", view: "main", type: "page", url: site.origin });
process.send?.({ pid: stage.pid, directory: stage.directory });
