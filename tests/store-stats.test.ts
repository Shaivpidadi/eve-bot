import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** `updateDoc` conflict counts behind BOT_STORE_STATS=1 (plan R2.9). */
describe("store stats", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("BOT_STORE", "memory");
  });
  afterEach(() => vi.restoreAllMocks());

  // Loaded after resetModules, so the error class is the one `isConflict` knows.
  const load = async () => ({ store: await import("../agent/lib/store/index"), stats: await import("../agent/lib/store/stats"), kv: await import("../agent/lib/store/kv") });

  it("counts nothing when off", async () => {
    const { store, stats } = await load();
    await store.updateDoc<number>("jobs/a.json", (n) => (n ?? 0) + 1);
    expect(stats.storeStats()).toEqual({});
  });

  it("counts calls, retries and the worst case per kind of document", async () => {
    vi.stubEnv("BOT_STORE_STATS", "1");
    const { store, stats, kv: { KvConflictError } } = await load();
    const kv = store.store();
    const put = kv.put.bind(kv);
    let refusals = 2;
    vi.spyOn(kv, "put").mockImplementation(async (key, value, options) => {
      if (key.startsWith("budget/") && refusals-- > 0) throw new KvConflictError(key);
      return put(key, value, options);
    });
    await store.updateDoc<number>("budget/default.json", (n) => (n ?? 0) + 1);
    await store.updateDoc<number>("jobs/default/j1.json", (n) => (n ?? 0) + 1);
    await store.updateDoc<number>("jobs/default/j1.json", () => null);
    expect(stats.storeStats()).toEqual({
      budget: { calls: 1, retries: 2, exhausted: 0, maxAttempts: 3 },
      jobs: { calls: 2, retries: 0, exhausted: 0, maxAttempts: 1 },
    });
    expect(stats.storeStatsLine()).toBe("[bot] store: budget 1 calls, 2 retries, 0 exhausted, max 3");
  });

  it("counts a call that ran out of attempts", async () => {
    vi.stubEnv("BOT_STORE_STATS", "1");
    const { store, stats, kv: { KvConflictError } } = await load();
    vi.spyOn(store.store(), "put").mockRejectedValue(new KvConflictError("budget/x.json"));
    await expect(store.updateDoc<number>("budget/x.json", (n) => (n ?? 0) + 1, 2)).rejects.toThrow(KvConflictError);
    expect(stats.storeStats().budget).toEqual({ calls: 1, retries: 1, exhausted: 1, maxAttempts: 2 });
  });
});
