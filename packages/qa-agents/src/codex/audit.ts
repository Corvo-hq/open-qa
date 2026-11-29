import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const RESOURCE_TOOLS = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);
export function allowedTool(name: string): boolean {
  return (
    /^mcp__qa(?:__|\.)[^.]+$/.test(name) ||
    RESOURCE_TOOLS.has(name.replace(/^(?:functions\.|mcp__codex__)/, ""))
  );
}
async function rollouts(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  );
  return (
    await Promise.all(
      entries.map((entry) =>
        entry.isDirectory()
          ? rollouts(join(directory, entry.name))
          : Promise.resolve(entry.name.endsWith(".jsonl") ? [join(directory, entry.name)] : [])
      )
    )
  ).flat();
}

// SDK items omit some rejected custom calls; the CLI's persisted response items retain them.
export async function auditRollouts(
  home: string,
  required: boolean,
  toolMode?: "none"
): Promise<void> {
  const files = await rollouts(join(home, "sessions"));
  if (required && !files.length) throw new Error("Codex did not produce an auditable rollout");
  for (const file of files) {
    for (const line of (await readFile(file, "utf8")).split("\n").filter(Boolean)) {
      const row = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
      const payload = row.payload;
      if (
        row.type !== "response_item" ||
        !payload ||
        typeof payload.type !== "string" ||
        !payload.type.endsWith("_call")
      )
        continue;
      const name =
        typeof payload.name === "string"
          ? `${typeof payload.namespace === "string" ? `${payload.namespace}.` : ""}${payload.name}`
          : payload.type;
      if (toolMode === "none" || !allowedTool(name))
        throw new Error(`Codex attempted a tool outside the qa MCP server: ${name}`);
    }
  }
}
