import { gitEnvironment } from "./git-environment";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SecretRedactor } from "@corvo/qa-engine";

const execute = promisify(execFile);
const sourceExtension = /\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|md|mdx)$/i;
const sensitivePath =
  /(?:^|[./_-])(?:env|config|settings|credentials?|secrets?|tokens?|passwords?|private|keys?|auth|fixtures?|snapshots?|node_modules|vendor)(?:$|[./_-])/i;
const sensitiveContent =
  /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)[\w-]*["']?\s*[:=]|\b(?:AKIA[\dA-Z]{16}|gh[pousr]_[\w]{20,}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)|https?:\/\/[^\s/]+:[^\s/]+@|https?:\/\/[^\s"'<>]*\?/i;
// Unknown opaque values can be credentials even when their names are innocuous.
const opaqueValue = /[A-Za-z\d_+/=-]{32,}/;

export function safeClassificationSource(path: string): boolean {
  return (
    path.length <= 512 &&
    path
      .split("/")
      .every((part) => !!part && part !== "." && part !== ".." && !part.startsWith(".")) &&
    /^[\w./-]+$/.test(path) &&
    sourceExtension.test(path) &&
    !sensitivePath.test(path)
  );
}

/** Exact operator-owned paths only; never infer a scope from actor/page/model text. */
export async function scopedClassificationDiff(options: {
  root: string;
  baseline: string;
  current: string;
  modelKeys?: readonly string[];
  sourceFiles?: readonly string[];
  redactor: SecretRedactor;
}): Promise<string | null> {
  const files = options.sourceFiles;
  if (!files?.length || files.length > 64 || !files.every(safeClassificationSource)) return null;
  const paths = [...new Set(files)].map((file) => `:(top,literal)${file}`);
  const git = async (args: string[]) =>
    (
      await execute("git", args, {
        cwd: options.root,
        env: gitEnvironment(options.modelKeys),
        timeout: 5000,
        maxBuffer: 128_000,
      })
    ).stdout;
  try {
    for (const revision of [options.baseline, options.current]) {
      const entries = (await git(["ls-tree", "-rz", revision, "--", ...paths]))
        .split("\0")
        .filter(Boolean);
      // Missing/deleted files, symlinks, submodules and directories cannot establish a safe scope.
      if (
        entries.length !== new Set(files).size ||
        entries.some((entry) => !/^100(?:644|755) blob /.test(entry))
      )
        return null;
    }
    const diff = await git([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      options.baseline,
      options.current,
      "--",
      ...paths,
    ]);
    if (!diff.trim() || /Binary files|GIT binary patch/.test(diff) || diff.includes("\0"))
      return null;
    const redacted = options.redactor.text(diff);
    const content = redacted
      .split("\n")
      .filter((line) => /^[ +-]/.test(line) && !/^(?:---|\+\+\+) /.test(line))
      .join("\n");
    if (sensitiveContent.test(content) || opaqueValue.test(content)) return null;
    return redacted;
  } catch {
    return null;
  }
}
