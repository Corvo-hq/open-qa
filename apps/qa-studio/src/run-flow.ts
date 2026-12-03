import { createHash } from "node:crypto";
import { compile, qaConfigSchema } from "@corvo/qa-engine";
import { FileRunReader, parseYamlSource } from "@corvo/qa-inspect/server";
import { flowFiles, loadFlowFile } from "./flow-files";
import { readSafeFile } from "./files.mjs";

type Snapshot = Awaited<ReturnType<FileRunReader["readMetadata"]>>["executionSnapshot"];
const digest = (input: string) => createHash("sha256").update(input).digest("hex");

export async function runFlow(root: string, key: string, snapshot: Snapshot) {
  const refs = snapshot.status === "recorded" ? snapshot.snapshot.definitions : null;
  const configText = await readSafeFile(root, "config.yaml");
  const config = qaConfigSchema.parse(parseYamlSource("config.yaml", configText).value);
  const files = refs ? [refs.flow.source] : await flowFiles(root);
  for (const file of files) {
    if (
      !/\.flow\.(yaml|ts)$/.test(file) ||
      file
        .split("/")
        .some(
          (p) =>
            p.startsWith(".") || ["runs", "artifacts", "node_modules", "recordings"].includes(p)
        )
    )
      continue;
    try {
      const { flow, content, suiteSource, suiteContent } = await loadFlowFile(root, file, config);
      if (flow.key !== key) continue;
      const plan = compile(flow);
      const matched =
        refs &&
        digest(content) === refs.flow.sha256 &&
        (refs.suite
          ? refs.suite.source === suiteSource && digest(suiteContent ?? "") === refs.suite.sha256
          : !suiteSource) &&
        (refs.config
          ? refs.config.source === "config.yaml" && digest(configText) === refs.config.sha256
          : !config.defaults);
      const prerequisites = [
        ...new Set([
          ...(plan.lease ? ["Lease " + plan.lease] : []),
          ...plan.lanes.flatMap((l) => (l.spec.lease ? [l.actor + " needs " + l.spec.lease] : [])),
          ...plan.hooks.setup.map((h) => "Run " + h.hook),
        ]),
      ];
      return {
        plan,
        summary: {
          name: flow.name,
          story: flow.story,
          revision: matched ? "Recorded revision" : "Current project definition",
          prerequisites,
          actors: plan.lanes.map(
            (l) =>
              l.actor + (l.spec.role && l.spec.role !== l.actor ? " (" + l.spec.role + ")" : "")
          ),
        },
      };
    } catch {
      continue;
    }
  }
  return null;
}
