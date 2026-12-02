/**
 * One SQL connection the Postgres store is written against, whether it is a
 * real Postgres server (`postgres`, for Neon, Supabase or a Docker database)
 * or PGlite (Postgres compiled to WASM, in this process, for `npm run dev` and
 * tests). See docs/plan/e2e-plan.md, track S.
 *
 * Both drivers are loaded with `import()` only when this store is chosen, so a
 * deployment on Blob or disk never loads either (and PGlite's WASM never
 * reaches a bundle that does not ask for it).
 */

export interface Sql {
  /** Runs one statement with `$1…` parameters and returns its rows. */
  query<R extends Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<R[]>;
  /** Runs `work` in one transaction: committed if it returns, rolled back if it throws. */
  transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type SqlConfig =
  | { readonly driver: "postgres"; readonly url: string; readonly migrateUrl: string }
  | { readonly driver: "pglite"; readonly dir: string | null };

type Env = Readonly<Record<string, string | undefined>>;

const set = (value: string | undefined): string | null => (value === undefined || value.trim() === "" ? null : value.trim());

/**
 * Where the Postgres store lives:
 *
 * - `BOT_POSTGRES_URL`: a Postgres server. Pooled URLs (Neon's default goes
 *   through PgBouncer in transaction mode) are fine; migrations then use
 *   `BOT_POSTGRES_URL_UNPOOLED` when it is set (Neon's `DATABASE_URL_UNPOOLED`).
 * - Otherwise PGlite: `BOT_PGLITE_DIR` (`memory://` for nothing on disk), else
 *   `pglite/` under `BOT_DATA_DIR` (default `.data`).
 */
export function sqlConfig(env: Env = process.env): SqlConfig {
  const url = set(env.BOT_POSTGRES_URL);
  if (url !== null) return { driver: "postgres", url, migrateUrl: set(env.BOT_POSTGRES_URL_UNPOOLED) ?? url };
  // A function's disk does not outlive it: on Vercel the store needs a server.
  if (env.VERCEL === "1") throw new Error("On Vercel, BOT_STORE=postgres needs BOT_POSTGRES_URL (a Neon or Supabase database, for example).");
  const dir = set(env.BOT_PGLITE_DIR);
  if (dir === "memory://") return { driver: "pglite", dir: null };
  return { driver: "pglite", dir: dir ?? `${set(env.BOT_DATA_DIR) ?? ".data"}/pglite` };
}

/** Opens a connection: `url` overrides the config's (migrations pass the unpooled one). */
export async function openSql(config: SqlConfig, url?: string): Promise<Sql> {
  if (config.driver === "postgres") return openPostgres(url ?? config.url);
  const { PGlite } = await import("@electric-sql/pglite");
  const db = config.dir === null ? new PGlite() : new PGlite(config.dir);
  type Queryable = Pick<InstanceType<typeof PGlite>, "query">;
  const wrap = (target: Queryable, inTransaction: boolean): Sql => ({
    async query<R extends Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
      return (await target.query<R>(text, [...params])).rows;
    },
    transaction(work) {
      if (inTransaction) throw new Error("Transactions do not nest.");
      return db.transaction((tx) => work(wrap(tx, true)));
    },
    close: () => (inTransaction ? Promise.resolve() : db.close()),
  });
  return wrap(db, false);
}

async function openPostgres(url: string): Promise<Sql> {
  const { default: postgres } = await import("postgres");
  // No prepared statements: PgBouncer in transaction mode cannot keep them.
  const sql = postgres(url, { prepare: false, max: 5, idle_timeout: 20, onnotice: () => undefined });
  type Runner = Pick<typeof sql, "unsafe">;
  const wrap = (target: Runner, inTransaction: boolean): Sql => ({
    async query<R extends Record<string, unknown>>(text: string, params: readonly unknown[] = []) {
      return [...(await target.unsafe(text, params as never[]))] as unknown as R[];
    },
    async transaction<T>(work: (tx: Sql) => Promise<T>) {
      if (inTransaction) throw new Error("Transactions do not nest.");
      return (await sql.begin((tx) => work(wrap(tx, true)))) as T;
    },
    close: () => (inTransaction ? Promise.resolve() : sql.end({ timeout: 5 })),
  });
  return wrap(sql, false);
}
