/**
 * How often `updateDoc` meets a conflict, per kind of document, so the
 * Postgres decision (docs/decisions/0001-state-store.md, third trigger:
 * "measure conflict/retry counts first") rests on numbers. Off unless
 * `BOT_STORE_STATS=1`; counts live in this process only.
 */
export interface StoreStat {
  /** `updateDoc` calls that finished, by writing or by abandoning. */
  calls: number;
  /** Conflicts met and retried. */
  retries: number;
  /** Calls that ran out of attempts and threw. */
  exhausted: number;
  /** The most attempts one call needed. */
  maxAttempts: number;
}

const stats = new Map<string, StoreStat>();

export const storeStatsOn = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env.BOT_STORE_STATS === "1";

/** The kind of document a key is: its first path segment (`jobs`, `budget`, `actions`…). */
export const statGroup = (key: string): string => key.split("/")[0] || key;

/** Records one finished `updateDoc`: how many attempts it took, and whether it gave up. */
export function noteUpdate(key: string, attempts: number, exhausted: boolean): void {
  if (!storeStatsOn()) return;
  const group = statGroup(key);
  const stat = stats.get(group) ?? { calls: 0, retries: 0, exhausted: 0, maxAttempts: 0 };
  stat.calls += 1;
  stat.retries += attempts - 1;
  if (exhausted) stat.exhausted += 1;
  stat.maxAttempts = Math.max(stat.maxAttempts, attempts);
  stats.set(group, stat);
}

export function storeStats(): Readonly<Record<string, Readonly<StoreStat>>> {
  return Object.fromEntries([...stats].sort(([a], [b]) => a.localeCompare(b)).map(([group, stat]) => [group, { ...stat }]));
}

/** One line for the log, or null when nothing conflicted. */
export function storeStatsLine(): string | null {
  const busy = Object.entries(storeStats()).filter(([, stat]) => stat.retries > 0 || stat.exhausted > 0);
  if (busy.length === 0) return null;
  return `[bot] store: ${busy.map(([group, s]) => `${group} ${s.calls} calls, ${s.retries} retries, ${s.exhausted} exhausted, max ${s.maxAttempts}`).join("; ")}`;
}

export function resetStoreStats(): void {
  stats.clear();
}
