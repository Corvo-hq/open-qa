import { readFile } from "node:fs/promises";
import ts from "typescript";
import type { FlowSpec } from "@corvo/qa-engine";
import { consumerManifest } from "./hooks/consumer";
import { resolveHook } from "./hooks/loader";

/** Check registry metadata only. Never import/execute hook code or send it to the model. */
export async function validateDraftHooks(
  root: string,
  hooks: Pick<FlowSpec, "setup" | "teardown">
): Promise<void> {
  const registeredNames = new Set((await consumerManifest(root))?.hooks);
  for (const call of [...(hooks.setup ?? []), ...(hooks.teardown ?? [])]) {
    if (registeredNames.has(call.hook)) continue;
    try {
      const { file, exportName } = await resolveHook(root, call.hook);
      const source = ts.createSourceFile(
        file,
        await readFile(file, "utf8"),
        ts.ScriptTarget.Latest,
        true
      );
      const registered = source.statements.some((statement) => {
        const exported =
          ts.canHaveModifiers(statement) &&
          ts
            .getModifiers(statement)
            ?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
        if (!exported) return false;
        if (ts.isFunctionDeclaration(statement)) return statement.name?.text === exportName;
        return (
          ts.isVariableStatement(statement) &&
          statement.declarationList.declarations.some(
            (declaration) =>
              ts.isIdentifier(declaration.name) && declaration.name.text === exportName
          )
        );
      });
      if (registered) continue;
    } catch {
      // Registry paths and source diagnostics must not leak into model inputs or CLI errors.
    }
    throw new Error(`Suite hook is not registered: ${call.hook}`);
  }
}
