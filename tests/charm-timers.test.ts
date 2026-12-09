import { describe, expect, it } from "vitest";

import { realTimers } from "../agent/lib/charm/types";

/** The charm's real sleep, which a turn calls once per packet of its voice. */
describe("realTimers.sleep", () => {
  it("takes its abort listener away when it wakes, so a long turn's signal does not collect them", async () => {
    let added = 0;
    let removed = 0;
    const signal = Object.assign(new AbortController().signal, {});
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => (added += 1, add(...args))) as typeof add;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => (removed += 1, remove(...args))) as typeof remove;
    for (let i = 0; i < 5; i += 1) await realTimers.sleep(1, signal);
    expect([added, removed]).toEqual([5, 5]);
  });

  it("stops at once for a signal already aborted, instead of sleeping the whole time", async () => {
    const started = Date.now();
    await expect(realTimers.sleep(5_000, AbortSignal.abort())).rejects.toThrow("aborted");
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
