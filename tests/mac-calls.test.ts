import { beforeEach, describe, expect, it, vi } from "vitest";

/** Calls to a paired Mac through the store (plan M1.1). */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
});

const T0 = Date.parse("2026-12-01T12:00:00Z");
const load = () => import("../agent/lib/mac/calls");
const read = { workspaceId: "default", computerId: "mac_1", tool: "screenshot", args: {}, change: false, timeoutMs: 30_000, now: T0 };

describe("calls to a Mac", () => {
  it("are claimed once, however many pollers race for them", async () => {
    const calls = await load();
    const call = await calls.queueCall(read);
    const claims = await Promise.all([1, 2, 3].map(() => calls.applyCall("default", call.id, { type: "claim" }, T0 + 10)));
    expect(claims.filter((claimed) => claimed?.state === "claimed")).toHaveLength(1);
    expect(await calls.applyCall("default", call.id, { type: "finish", result: { png: "…" } }, T0 + 20)).toMatchObject({ state: "done", result: { png: "…" } });
    expect(await calls.applyCall("default", call.id, { type: "fail", error: "again" }, T0 + 30)).toBeNull();
  });

  it("never run after their deadline, and a late result is dropped", async () => {
    const calls = await load();
    const stale = await calls.queueCall(read);
    expect(await calls.applyCall("default", stale.id, { type: "claim" }, T0 + 30_000)).toMatchObject({ state: "expired" });
    const slow = await calls.queueCall(read);
    await calls.applyCall("default", slow.id, { type: "claim" }, T0 + 5);
    expect(await calls.applyCall("default", slow.id, { type: "finish", result: "late" }, T0 + 31_000)).toMatchObject({ state: "expired" });
    expect((await calls.readCall("default", slow.id))?.result).toBeUndefined();
  });

  it("refuse a change on the Mac without an approved action", async () => {
    const calls = await load();
    await expect(calls.queueCall({ ...read, tool: "click", change: true })).rejects.toThrow("needs an approved action");
    expect(await calls.queueCall({ ...read, tool: "click", change: true, actionId: "act_1" })).toMatchObject({ state: "queued", actionId: "act_1" });
  });

  it("finish only once claimed", async () => {
    const { nextCall } = await load();
    const queued = { id: "c", workspaceId: "w", computerId: "m", tool: "t", args: {}, change: false, actionId: null, state: "queued" as const, createdAt: "", deadline: new Date(T0 + 1000).toISOString() };
    expect(nextCall(queued, { type: "finish", result: 1 }, T0)).toBeNull();
    expect(nextCall(queued, { type: "expire" }, T0)).toMatchObject({ state: "expired" });
  });
});
