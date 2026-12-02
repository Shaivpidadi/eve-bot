import type { Sql } from "./sql";

/**
 * The Postgres store's schema, as numbered migrations embedded here (eve loads
 * every module under `agent/`, so no loose `.sql` files). Append only: a
 * migration that has run is never edited. Each is a list of single statements.
 *
 * The store keeps documents only. Binary objects (computer backups, rewind
 * generations: tens to hundreds of MB) stay on Blob or disk; see
 * docs/plan/e2e-plan.md, S2.
 */
export const MIGRATIONS: readonly { readonly id: number; readonly statements: readonly string[] }[] = [
  {
    id: 1,
    statements: [
      `create table kv (
        key        text primary key,
        value      text not null,
        version    bigint not null,
        updated_at timestamptz not null default now()
      )`,
      // Prefix listing (`like 'jobs/%'`) uses this index whatever the database's collation.
      "create index kv_key_prefix on kv (key text_pattern_ops)",
    ],
  },
  {
    id: 2,
    // One counter for every write, so a deleted and re-created document never
    // takes a version an old reader still holds.
    statements: ["create sequence kv_version"],
  },
];

/** Any constant both runners agree on: one advisory lock for migrations. */
const LOCK = 74_360_001;

/**
 * Applies what has not run, in one transaction under a transaction-scoped
 * advisory lock: it is released at commit, so it holds through PgBouncer's
 * transaction pooling, and two servers starting together apply each
 * migration once. Returns the ids this call applied.
 */
export async function migrate(sql: Sql, migrations = MIGRATIONS): Promise<number[]> {
  return sql.transaction(async (tx) => {
    await tx.query("select pg_advisory_xact_lock($1)", [LOCK]);
    await tx.query("create table if not exists schema_migrations (id int primary key, applied_at timestamptz not null default now())");
    const done = new Set((await tx.query<{ id: number }>("select id from schema_migrations")).map((row) => Number(row.id)));
    const applied: number[] = [];
    for (const migration of [...migrations].sort((a, b) => a.id - b.id)) {
      if (done.has(migration.id)) continue;
      for (const statement of migration.statements) await tx.query(statement);
      await tx.query("insert into schema_migrations (id) values ($1)", [migration.id]);
      applied.push(migration.id);
    }
    return applied;
  });
}
