import { KvConflictError, type Kv, type KvPutOptions } from "./kv";
import type { Sql } from "./sql";

/** Escapes `\`, `%` and `_` so a prefix matches only itself in `like … escape '\'`. */
export const likePrefix = (prefix: string): string => `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const NEXT = "nextval('kv_version')";

/**
 * The store on Postgres (docs/plan/e2e-plan.md, S2): documents in the `kv`
 * table, binary objects in `bytes` (Blob on Vercel, disk standalone), since
 * computer backups are archives of tens to hundreds of MB that do not belong
 * in database rows. `list` and `getBytes` see both, as one key space, which is
 * what export relies on. Versions come from one sequence, returned as text.
 *
 * `sql` must already be migrated (`./migrations`).
 */
export function postgresKv(sql: Sql, bytes: Kv, name = "postgres"): Kv {
  const one = async (text: string, params: readonly unknown[]): Promise<string | null> => {
    const rows = await sql.query<{ version: string }>(text, params);
    return rows[0]?.version ?? null;
  };

  return {
    name,
    async get(key) {
      const rows = await sql.query<{ value: string; version: string }>("select value, version::text as version from kv where key = $1", [key]);
      return rows[0] === undefined ? null : { value: rows[0].value, version: rows[0].version };
    },
    async put(key, value, options: KvPutOptions = {}) {
      const expected = options.expectedVersion;
      let version: string | null;
      if (expected === undefined) {
        version = await one(
          `insert into kv (key, value, version) values ($1, $2, ${NEXT})
           on conflict (key) do update set value = excluded.value, version = ${NEXT}, updated_at = now()
           returning version::text as version`,
          [key, value],
        );
      } else if (expected === null) {
        version = await one(`insert into kv (key, value, version) values ($1, $2, ${NEXT}) on conflict (key) do nothing returning version::text as version`, [key, value]);
      } else {
        // A version from another driver (a hash, an ETag) can never match here.
        version = /^\d+$/.test(expected)
          ? await one(`update kv set value = $2, version = ${NEXT}, updated_at = now() where key = $1 and version = $3::bigint returning version::text as version`, [key, value, expected])
          : null;
      }
      if (version === null) throw new KvConflictError(key);
      return version;
    },
    async delete(key) {
      await sql.query("delete from kv where key = $1", [key]);
      await bytes.delete(key);
    },
    async list(prefix) {
      const rows = await sql.query<{ key: string }>("select key from kv where key like $1 escape '\\'", [likePrefix(prefix)]);
      return [...new Set([...rows.map((row) => row.key), ...(await bytes.list(prefix))])].sort();
    },
    putBytes: (key, data) => bytes.putBytes(key, data),
    async getBytes(key) {
      const stored = await bytes.getBytes(key);
      if (stored !== null) return stored;
      const doc = await this.get(key);
      return doc === null ? null : new TextEncoder().encode(doc.value);
    },
  };
}
