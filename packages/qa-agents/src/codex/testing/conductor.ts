// A separate conductor process lets the parent-death test exercise orphan cleanup.
import { CodexRuntime, type CodexRuntimeOptions } from "../runtime";
import type { AgentStartOptions } from "@corvo/qa-engine";

const runtime = new CodexRuntime(JSON.parse(process.argv[2]!) as CodexRuntimeOptions);
const session = await runtime.start(JSON.parse(process.argv[3]!) as AgentStartOptions);
try {
  for await (const event of session.turn("wait")) {
    if (event.kind === "text") process.send?.("ready");
  }
} finally {
  await session.close();
}
