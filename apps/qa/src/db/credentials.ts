import type { QaDatabase } from "./database";
import { publicId } from "../public-id";
import {
  assertPersonalReference,
  cloudRuntimeSchema,
  parseCredentialReference,
  type CloudRuntime,
  type CredentialReference,
  type CredentialReferences,
} from "../credential-references";

export class PgCredentialStore implements CredentialReferences {
  // The existing provider key stores the runtime ID: reconnecting a different
  // credential kind replaces that user's runtime link instead of adding one.
  constructor(
    private readonly db: { pool: Pick<QaDatabase["pool"], "query"> },
    private readonly project: string,
    private readonly secretProject: string
  ) {
    if (!publicId.safeParse(project).success || !publicId.safeParse(secretProject).success)
      throw new Error("Invalid model credential project");
  }
  private identity(userId: string, runtime?: CloudRuntime) {
    if (
      !publicId.safeParse(userId).success ||
      (runtime !== undefined && !cloudRuntimeSchema.safeParse(runtime).success)
    )
      throw new Error("Invalid model credential identity");
  }
  async get(userId: string, runtime: CloudRuntime): Promise<CredentialReference | undefined> {
    this.identity(userId, runtime);
    const { rows } = await this.db.pool.query<CredentialReference>(
      `SELECT user_id AS "userId",provider AS runtime,secret_ref AS "secretRef",
       floor(extract(epoch FROM expires_at)*1000)::double precision AS "expiresAt"
       FROM qa.credentials WHERE project_id=$1 AND user_id=$2 AND provider=$3`,
      [this.project, userId, runtime]
    );
    return rows[0] ? this.parse(rows[0]) : undefined;
  }
  async list(userId: string): Promise<CredentialReference[]> {
    this.identity(userId);
    const { rows } = await this.db.pool.query<CredentialReference>(
      `SELECT user_id AS "userId",provider AS runtime,secret_ref AS "secretRef",
       floor(extract(epoch FROM expires_at)*1000)::double precision AS "expiresAt"
       FROM qa.credentials WHERE project_id=$1 AND user_id=$2 ORDER BY provider`,
      [this.project, userId]
    );
    return rows.map((row) => this.parse(row));
  }
  async put(input: unknown): Promise<void> {
    const link = this.parse(input);
    await this.db.pool.query(
      `INSERT INTO qa.credentials(project_id,user_id,provider,secret_ref,expires_at) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT(project_id,user_id,provider) DO UPDATE SET secret_ref=EXCLUDED.secret_ref,expires_at=EXCLUDED.expires_at`,
      [
        this.project,
        link.userId,
        link.runtime,
        link.secretRef,
        link.expiresAt === null ? null : new Date(link.expiresAt),
      ]
    );
  }
  async remove(userId: string, runtime: CloudRuntime): Promise<void> {
    this.identity(userId, runtime);
    await this.db.pool.query(
      "DELETE FROM qa.credentials WHERE project_id=$1 AND user_id=$2 AND provider=$3",
      [this.project, userId, runtime]
    );
  }
  private parse(input: unknown) {
    const link = parseCredentialReference(input);
    assertPersonalReference(link, this.secretProject);
    return link;
  }
}
