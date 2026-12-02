import { mkdir } from "node:fs/promises";

import { KvConflictError, type Kv, type KvPutOptions } from "./kv";
import { migrate } from "./migrations";
import { openSql, type Sql, type SqlConfig } from "./sql";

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
/** A store that can run work in one database transaction (only Postgres can). */
export interface TransactionalKv extends Kv {
  transaction<T>(work: (tx: TxKv) => Promise<T>): Promise<T>;
}

/**
 * The store inside a transaction. `lock` takes a lock on one key until the
 * transaction ends: it holds for keys that do not exist yet, which `select …
 * for update` cannot. Binary objects written here are not part of the
 * transaction (they live outside the database).
 */
export interface TxKv extends Kv {
  lock(key: string): Promise<void>;
}

export function postgresKv(sql: Sql, bytes: Kv, name = "postgres"): TransactionalKv {
  return {
    ...documents(sql, bytes, name),
    transaction: (work) => sql.transaction((tx) => work({ ...documents(tx, bytes, name), lock: async (key) => void (await tx.query("select pg_advisory_xact_lock(hashtext($1))", [key])) })),
  };
}

function documents(sql: Sql, bytes: Kv, name: string): Kv {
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

/**
 * One migrated connection per database per process, kept on `globalThis`:
 * eve's dev runtime loads this module afresh for each request, and a second
 * PGlite on one directory neither sees the first one's writes nor survives
 * long; on a server, each copy would hold a pool of its own. In-memory PGlite
 * (`dir: null`) is never shared: each store is its own database.
 */
const OPENED = Symbol.for("bot.store.postgres.opened");

function shared(key: string | null, open: () => Promise<Sql>): Promise<Sql> {
  if (key === null) return open();
  const all = ((globalThis as { [OPENED]?: Map<string, Promise<Sql>> })[OPENED] ??= new Map());
  const existing = all.get(key);
  if (existing !== undefined) return existing;
  const opening = open();
  all.set(key, opening);
  opening.catch(() => all.delete(key));
  return opening;
}

/**
 * The Postgres store as `store()` hands it out: synchronous to create, and it
 * opens the connection and applies migrations on first use (over the unpooled
 * URL when one is configured). A failed start is retried on the next call.
 */
export function lazyPostgresKv(config: SqlConfig, bytes: Kv): TransactionalKv {
  let ready: Promise<TransactionalKv> | undefined;
  const connect = async (): Promise<Sql> => {
    if (config.driver === "pglite" && config.dir !== null) await mkdir(config.dir, { recursive: true });
    const sql = await openSql(config);
    try {
      if (config.driver === "postgres" && config.migrateUrl !== config.url) {
        const direct = await openSql(config, config.migrateUrl);
        await migrate(direct).finally(() => direct.close());
      } else {
        await migrate(sql);
      }
    } catch (error) {
      await sql.close().catch(() => undefined);
      throw error;
    }
    return sql;
  };
  const key = config.driver === "postgres" ? `postgres:${config.url}` : config.dir === null ? null : `pglite:${config.dir}`;
  const open = async (): Promise<TransactionalKv> => postgresKv(await shared(key, connect), bytes, config.driver);
  const kv = () =>
    (ready ??= open().catch((error: unknown) => {
      ready = undefined;
      throw error;
    }));
  return {
    name: config.driver,
    get: async (key) => (await kv()).get(key),
    put: async (key, value, options) => (await kv()).put(key, value, options),
    delete: async (key) => (await kv()).delete(key),
    list: async (prefix) => (await kv()).list(prefix),
    putBytes: async (key, data) => (await kv()).putBytes(key, data),
    getBytes: async (key) => (await kv()).getBytes(key),
    transaction: async (work) => (await kv()).transaction(work),
  };
}
