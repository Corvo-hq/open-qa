import { afterEach, describe, expect, it, vi } from "vitest";
import { QaDatabase } from "./database";
import { PgCredentialStore } from "./credentials";

const db = new QaDatabase("postgresql://fake:fake@127.0.0.1/unused");
const link = {
  userId: "alice",
  runtime: "claude-code",
  secretRef: "projects/fake-cloud/secrets/qa-user-alice-claude-code/versions/latest",
  expiresAt: 2000,
};
afterEach(() => vi.restoreAllMocks());
function fixture() {
  const query = vi.fn(async (_sql: string, _parameters: unknown[]) => ({
    rows: [],
    rowCount: 0,
    command: "SELECT",
    oid: 0,
    fields: [],
  }));
  vi.spyOn(db.pool, "query").mockImplementation(query as unknown as typeof db.pool.query);
  const store = new PgCredentialStore(db, "project-one", "fake-cloud");
  return { query, store };
}
describe("model credential metadata boundaries", () => {
  it.each([
    { ...link, token: "secret-sentinel" },
    { ...link, env: { TOKEN: "secret-sentinel" } },
    { ...link, secretRef: "secret-sentinel" },
    { ...link, userId: "bad\0secret-sentinel" },
    { ...link, runtime: "codex" },
    { ...link, expiresAt: NaN },
    { ...link, secretRef: link.secretRef.replace("alice", "bob") },
    { ...link, secretRef: link.secretRef.replace("fake-cloud", "other-cloud") },
  ])("rejects raw secrets, unsafe identity/ref/expiry before SQL", async (input) => {
    const { query, store } = fixture();
    const error = await store.put(input).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain("secret-sentinel");
    expect(query).not.toHaveBeenCalled();
  });
  it("stores only scoped references and expiry, replacing the same runtime link", async () => {
    const { query, store } = fixture();
    await store.put(link);
    expect(query.mock.calls[0]).toEqual([
      expect.stringContaining("ON CONFLICT(project_id,user_id,provider)"),
      ["project-one", "alice", "claude-code", link.secretRef, new Date(2000)],
    ]);
  });
  it("scopes every read and delete to the project, user and runtime", async () => {
    const { query, store } = fixture();
    expect(await store.get("alice", "claude-code")).toBeUndefined();
    expect(await store.list("alice")).toEqual([]);
    await store.remove("alice", "claude-code");
    expect(query.mock.calls.map((call) => call[1])).toEqual([
      ["project-one", "alice", "claude-code"],
      ["project-one", "alice"],
      ["project-one", "alice", "claude-code"],
    ]);
    for (const call of query.mock.calls) expect(call[0]).toContain("project_id=$1 AND user_id=$2");
  });
});
