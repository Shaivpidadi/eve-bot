import { blobKv } from "./blob";
import { fileKv } from "./fs";
import { isConflict, type Kv } from "./kv";
import { inMemoryKv } from "./memory";
import { lazyPostgresKv, type TransactionalKv } from "./postgres";
import { sqlConfig } from "./sql";
import { noteUpdate } from "./stats";

export { KvConflictError, isConflict, type Kv, type KvRecord } from "./kv";

let cached: Kv | undefined;

/**
 * Picks the durable store once per process.
 *
 * - `BOT_STORE=blob|fs|memory|postgres` forces a driver. Postgres is never
 *   picked on its own, even with a database URL in the environment: a project
 *   may hold one for something else, and must keep the store it has.
 * - Vercel Blob when its credentials are present, or when running on Vercel.
 * - Local disk (`BOT_DATA_DIR`, default `.data`) everywhere else: a standalone
 *   server as much as `eve dev`. In-memory, the only lossy option, is never
 *   picked on its own.
 */
export function store(): Kv {
  if (cached !== undefined) return cached;
  cached = select();
  return cached;
}

function select(): Kv {
  const prefix = process.env.BOT_STORE_PREFIX ?? "bot/v1";
  const forced = process.env.BOT_STORE;
  if (forced === "blob") return blobKv(prefix);
  if (forced === "fs") return fileKv(process.env.BOT_DATA_DIR ?? ".data");
  if (forced === "memory") return inMemoryKv();
  if (forced === "postgres") return lazyPostgresKv(sqlConfig(), blobConfigured() ? blobKv(prefix) : fileKv(process.env.BOT_DATA_DIR ?? ".data"));

  if (blobConfigured()) return blobKv(prefix);
  return fileKv(process.env.BOT_DATA_DIR ?? ".data");
}

/** Blob credentials, or running on Vercel. An empty `BLOB_READ_WRITE_TOKEN=` line in .env is not a credential. */
function blobConfigured(): boolean {
  const set = (name: string) => (process.env[name] ?? "").trim() !== "";
  return set("BLOB_READ_WRITE_TOKEN") || set("BLOB_STORE_ID") || process.env.VERCEL === "1";
}

export interface Doc<T> {
  readonly value: T;
  readonly version: string;
}

export async function readDoc<T>(key: string): Promise<Doc<T> | null> {
  const record = await store().get(key);
  if (record === null) return null;
  return { value: JSON.parse(record.value) as T, version: record.version };
}

export async function writeDoc<T>(
  key: string,
  value: T,
  expectedVersion?: string | null,
): Promise<string> {
  return store().put(key, JSON.stringify(value, null, 2), { expectedVersion });
}

/**
 * Creates a document under a key nobody else writes (one named by a fresh
 * id), exactly once.
 *
 * On Blob a create-only write that landed can come back as "already exists":
 * the SDK retries a request whose answer was lost, and the retry meets its own
 * write (docs/decisions/0001-state-store.md). A key made from a fresh id can
 * only hold this call's own write, so finding exactly these bytes there is
 * success. Anything else at the key is a real conflict and still throws.
 *
 * Not for dedupe keys that several writers share (an inbox event id): there,
 * identical bytes from another writer would be read as this call's own.
 */
export async function createDoc<T>(key: string, value: T): Promise<string> {
  try {
    return await writeDoc(key, value, null);
  } catch (error) {
    if (!isConflict(error)) throw error;
    const landed = await store().get(key);
    if (landed === null || landed.value !== JSON.stringify(value, null, 2)) throw error;
    return landed.version;
  }
}

export function writeBytes(key: string, bytes: Uint8Array): Promise<void> {
  return store().putBytes(key, bytes);
}

export function readBytes(key: string): Promise<Uint8Array | null> {
  return store().getBytes(key);
}

export async function deleteDoc(key: string): Promise<void> {
  await store().delete(key);
}

export async function listDocs<T>(prefix: string): Promise<T[]> {
  const keys = await store().list(prefix);
  const docs = await Promise.all(keys.map((key) => readDoc<T>(key)));
  return docs.flatMap((doc) => (doc === null ? [] : [doc.value]));
}

/**
 * Serializes read-modify-write cycles for one key inside this process.
 *
 * Version checks alone are not enough here: two `updateDoc` calls in the same
 * runtime interleave at their `await` points, both read the same version, and
 * both then believe they won. The lock closes that window locally; the version
 * check below closes it between runtimes.
 */
const inFlight = new Map<string, Promise<unknown>>();

async function withKeyLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = inFlight.get(key) ?? Promise.resolve();
  const current = previous.then(run, run);
  const settled = current.then(
    () => undefined,
    () => undefined,
  );
  inFlight.set(key, settled);
  try {
    return await current;
  } finally {
    if (inFlight.get(key) === settled) inFlight.delete(key);
  }
}

/**
 * Read-modify-write with optimistic concurrency. `mutate` returns the next
 * value, or `null` to abandon the write (that is how a job claim reports "someone
 * else got there first" without throwing).
 *
 * A conflict means another writer committed in between, so the cycle re-reads
 * and re-runs `mutate` against the new value rather than overwriting it.
 */
export async function updateDoc<T>(
  key: string,
  mutate: (current: T | null) => T | null,
  attempts = 8,
): Promise<T | null> {
  const kv = store();
  if (isTransactional(kv)) return withKeyLock(key, () => lockedUpdate(kv, key, mutate));
  return withKeyLock(key, async () => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const doc = await readDoc<T>(key);
      const next = mutate(doc?.value ?? null);
      if (next === null) {
        noteUpdate(key, attempt + 1, false);
        return null;
      }
      try {
        await writeDoc(key, next, doc?.version ?? null);
        noteUpdate(key, attempt + 1, false);
        return next;
      } catch (error) {
        if (isConflict(error) && attempt === attempts - 1) noteUpdate(key, attempts, true);
        if (!isConflict(error) || attempt === attempts - 1) throw error;
        // The other writer may be another runtime mid-cycle: give it a moment, with jitter.
        // On Blob a cycle is a few hundred milliseconds, so a busy document (the
        // workspace budget under several Bots) needs the later, longer waits.
        await new Promise((resolve) => setTimeout(resolve, Math.min(40 * 2 ** attempt, 1_600) + Math.random() * 100));
      }
    }
    return null;
  });
}

const isTransactional = (kv: Kv): kv is TransactionalKv => typeof (kv as Partial<TransactionalKv>).transaction === "function";

/**
 * `updateDoc` on a store with transactions: lock the key, read, write, in one
 * transaction. Nothing can commit in between, so there is no conflict to
 * retry; the lock also covers a key that does not exist yet.
 */
export async function lockedUpdate<T>(kv: TransactionalKv, key: string, mutate: (current: T | null) => T | null): Promise<T | null> {
  const next = await kv.transaction(async (tx) => {
    await tx.lock(key);
    const record = await tx.get(key);
    const value = mutate(record === null ? null : (JSON.parse(record.value) as T));
    if (value !== null) await tx.put(key, JSON.stringify(value, null, 2), { expectedVersion: record?.version ?? null });
    return value;
  });
  noteUpdate(key, 1, false);
  return next;
}

/** Reads and writes inside `transaction()`. */
export interface Transaction {
  readDoc<T>(key: string): Promise<Doc<T> | null>;
  /** As `writeDoc`: `expectedVersion` undefined overwrites, null creates only. */
  writeDoc<T>(key: string, value: T, expectedVersion?: string | null): Promise<string>;
  deleteDoc(key: string): Promise<void>;
  /** Holds `key` until the transaction ends, whether or not it exists. */
  lock(key: string): Promise<void>;
}

/**
 * Runs `work` as one transaction: every write commits together or none does.
 * Only the Postgres store has transactions; on any other store this throws,
 * so no caller silently loses atomicity (use ordered writes there, 0001 rule 5).
 */
export async function transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
  const kv = store();
  if (!isTransactional(kv)) throw new Error(`transaction() needs the Postgres store; this one is ${kv.name}.`);
  return kv.transaction((tx) =>
    work({
      async readDoc<V>(key: string) {
        const record = await tx.get(key);
        return record === null ? null : { value: JSON.parse(record.value) as V, version: record.version };
      },
      writeDoc: (key, value, expectedVersion) => tx.put(key, JSON.stringify(value, null, 2), { expectedVersion }),
      deleteDoc: (key) => tx.delete(key),
      lock: (key) => tx.lock(key),
    }),
  );
}

/**
 * Whether the store answers, within `timeoutMs`: a read of a key nobody
 * writes. On Postgres that also means connected and migrated. For the setup
 * page, which says yes or no.
 */
export async function probeStore(timeoutMs = 3_000): Promise<{ readonly ok: boolean; readonly ms: number; readonly error?: string }> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    await Promise.race([store().get("health/probe.json"), timeout]);
    return { ok: true, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
}
