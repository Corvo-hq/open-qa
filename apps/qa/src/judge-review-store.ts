import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { appendAuditFile, readAuditFile } from "./adapters/file-trial-audit";
import { assertDirectory, ensureDirectory, hasCode } from "./adapters/local-files";
import { judgeReviewSchema, type JudgeReview } from "./attempt-audit";
import { assertPostgresText, type QaDatabase } from "./db/database";
import { publicId } from "./public-id";

function reviewDirectory(root: string, project: string, attempt: string) {
  return join(root, "judge-reviews", publicId.parse(project), publicId.parse(attempt));
}

export async function recordJudgeReview(
  root: string,
  db: QaDatabase | undefined,
  project: string,
  attempt: string,
  decision: JudgeReview
) {
  const review = judgeReviewSchema.parse(decision);
  const key = `judge:${randomUUID()}`;
  if (db) {
    assertPostgresText(review);
    await db.pool.query(
      "INSERT INTO qa.audit_decisions(project_id,subject,key,document) VALUES($1,$2,$3,$4)",
      [publicId.parse(project), `attempt:${publicId.parse(attempt)}`, key, review]
    );
  } else {
    const directory = reviewDirectory(root, project, attempt);
    await ensureDirectory(directory);
    await appendAuditFile(join(directory, key.replace(":", "-") + ".json"), review);
  }
}

export async function readJudgeReviews(
  root: string,
  db: QaDatabase | undefined,
  project: string,
  attempt: string
) {
  if (db) {
    const { rows } = await db.pool.query<{ document: unknown }>(
      "SELECT document FROM qa.audit_decisions WHERE project_id=$1 AND subject=$2 AND key LIKE 'judge:%' ORDER BY (document->>'at')::double precision,key",
      [publicId.parse(project), `attempt:${publicId.parse(attempt)}`]
    );
    return rows.map(({ document }) => judgeReviewSchema.parse(document));
  }
  const directory = reviewDirectory(root, project, attempt);
  try {
    await assertDirectory(directory);
    const files = (await readdir(directory))
      .filter((file) => /^judge-[a-f0-9-]{36}\.json$/.test(file))
      .sort();
    const reviews = await Promise.all(
      files.map(async (file) => judgeReviewSchema.parse(await readAuditFile(join(directory, file))))
    );
    return reviews.sort((a, b) => a.at - b.at);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
}
