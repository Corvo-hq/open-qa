/** Relative QA source paths reserve this directory for unreviewed flows. */
export const DRAFT_DIRECTORY = "drafts";
export function isDraftPath(source: string): boolean {
  return source.split(/[\\/]/).includes(DRAFT_DIRECTORY);
}
