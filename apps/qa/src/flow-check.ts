import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { compile, CompileError } from "@corvo/qa-engine";
import { findQaRoot, loadFlowDocument, loadFlowDocuments } from "./flow-loader";
import { validateDraftHooks } from "./draft-hooks";
import { lintFlow } from "./flow-lint";

export async function checkFlows(
  path: string,
  options: { root?: string; lint: boolean; strict?: boolean }
): Promise<{ summary: string; diagnostics: string[]; failed: boolean }> {
  const target = resolve(path);
  const schemaDiagnostics = new Set<string>();
  function schemaError(error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw error;
    const message = error instanceof Error ? error.message : String(error);
    for (const line of message.split("\n"))
      schemaDiagnostics.add(line.replace(/^(.+:\d+:\d+) /, "$1 schema "));
  }
  let documents;
  let root: string;
  try {
    const targetStat = await stat(target);
    root = options.root ? resolve(options.root) : findQaRoot(target);
    documents = targetStat.isDirectory()
      ? await loadFlowDocuments(root, target, schemaError)
      : [await loadFlowDocument(target, root)];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw error;
    throw new Error(message.replace(/^(.+:\d+:\d+) /gm, "$1 schema "), { cause: error });
  }
  const diagnostics: string[] = [...schemaDiagnostics];
  let errors = diagnostics.length;
  let warnings = 0;
  for (const document of documents) {
    try {
      compile(document.flow, undefined, { providers: document.providers });
    } catch (error) {
      if (!(error instanceof CompileError)) throw error;
      diagnostics.push(...error.issues.map((issue) => document.diagnostic(issue, "compile")));
      errors += error.issues.length;
      continue;
    }
    try {
      await validateDraftHooks(root, document.flow);
    } catch (error) {
      diagnostics.push(
        document.diagnostic(
          {
            path: ["setup"],
            message: error instanceof Error ? error.message : "Invalid hook registry",
          },
          "hooks"
        )
      );
      errors++;
      continue;
    }
    if (options.lint) {
      const issues = lintFlow(document.flow, document.programSource);
      diagnostics.push(...issues.map((issue) => document.diagnostic(issue, issue.rule)));
      warnings += issues.length;
    }
  }
  return {
    summary: errors
      ? `validation failed with ${errors} errors`
      : options.lint
        ? `linted ${documents.length} flows, ${warnings} warnings`
        : `validated ${documents.length} flows`,
    diagnostics,
    failed: errors > 0 || (!!options.strict && warnings > 0),
  };
}
