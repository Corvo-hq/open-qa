import { createHash } from "node:crypto";
import type { z } from "zod";
import type { credentialConnectSchema, CredentialDto } from "@corvo/qa-engine/protocol";
import { PgCredentialStore } from "../db/credentials";
import { personalSecretName, type CloudRuntime } from "../credential-references";
import type { QaDatabase } from "../db/database";
import { backend, InvalidRequest } from "./errors";

export interface CredentialSecrets {
  // Reconnecting must disable all previous versions before returning the new reference.
  addVersion(name: string, payload: string): Promise<string>;
  revoke(name: string): Promise<void>;
}
export interface CredentialService {
  list(userId: string): Promise<CredentialDto[]>;
  connect(userId: string, input: z.infer<typeof credentialConnectSchema>): Promise<void>;
  revoke(userId: string, runtime: CloudRuntime): Promise<void>;
}
export class PgCredentialService implements CredentialService {
  private readonly links: PgCredentialStore;
  constructor(
    private readonly db: QaDatabase,
    private readonly project: string,
    private readonly secretProject: string,
    private readonly secrets: CredentialSecrets
  ) {
    this.links = new PgCredentialStore(db, project, secretProject);
  }
  async list(userId: string) {
    return (await this.links.list(userId)).map(
      (link): CredentialDto => ({
        id: link.runtime,
        expiresAt: link.expiresAt,
        state: link.expiresAt !== null && link.expiresAt <= Date.now() ? "expired" : "connected",
      })
    );
  }
  async connect(userId: string, input: z.infer<typeof credentialConnectSchema>) {
    if (input.expiresAt !== null && input.expiresAt <= Date.now())
      throw new InvalidRequest("Credential has expired");
    const payload = JSON.stringify({ kind: input.kind, token: input.token });
    await this.lock(userId, input.runtime, async (links) => {
      const name = personalSecretName(this.secretProject, userId, input.runtime);
      const secretRef = await backend("secret-manager", () =>
        this.secrets.addVersion(name, payload)
      );
      await links.put({ userId, runtime: input.runtime, secretRef, expiresAt: input.expiresAt });
    });
  }
  async revoke(userId: string, runtime: CloudRuntime) {
    await this.lock(userId, runtime, async (links) => {
      // Unlink first: a failing backend must never keep a credential usable by new runs.
      await links.remove(userId, runtime);
      await backend("secret-manager", () =>
        this.secrets.revoke(personalSecretName(this.secretProject, userId, runtime))
      );
    });
  }
  private async lock(
    userId: string,
    runtime: CloudRuntime,
    operation: (links: PgCredentialStore) => Promise<void>
  ) {
    const client = await this.db.pool.connect();
    const key = JSON.stringify([this.project, userId, runtime]);
    let broken = false;
    const onError = () => {
      broken = true;
    };
    client.on("error", onError);
    try {
      // Session lock spans the external write; SQL stays in autocommit so an
      // unsuccessful revocation cannot roll back the fail-closed unlink.
      await client.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [key]);
      await operation(new PgCredentialStore({ pool: client }, this.project, this.secretProject));
    } finally {
      try {
        if (!broken) await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]);
      } catch {
        broken = true;
      }
      client.release(broken);
      client.off("error", onError);
    }
  }
}
export function projectUserId(identity: string, project: string) {
  // The resolver's stored createdBy is also the credential owner. Project-specific
  // names prevent revocation in one QA project from destroying another's secret.
  return createHash("sha256")
    .update(JSON.stringify([identity, project]))
    .digest("hex");
}
