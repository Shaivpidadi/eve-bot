import { beforeEach, describe, expect, it, vi } from "vitest";

/** Signing keys for API tokens (plan T2): one active, rotation without signing anyone out. */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
  vi.stubEnv("BOT_AUTH_SECRET", "");
});

const load = () => import("../agent/lib/signing-keys");
const T0 = Date.parse("2026-12-01T12:00:00Z");

describe("signing keys", () => {
  it("make one active key on first use, even when asked twice at once", async () => {
    const keys = await load();
    const [a, b] = await Promise.all([keys.signingKeys(T0), keys.signingKeys(T0)]);
    expect(a.filter((key) => keys.stateOf(key, T0) === "active")).toHaveLength(1);
    expect(b.map((key) => key.kid)).toEqual(a.map((key) => key.kid));
    expect(a[0]!.sealed).toMatch(/^store:/);
    expect((await keys.openKey(a[0]!))?.byteLength).toBe(32);
  });

  it("rotate to a new active key; the old one verifies for the grace period, then retires and is dropped", async () => {
    const keys = await load();
    const [first] = await keys.signingKeys(T0);
    const rotated = await keys.rotateSigningKeys(T0 + 1000);
    expect(rotated.verifying).toEqual([first!.kid]);
    const after = await keys.signingKeys(T0 + 1000);
    expect(after.map((key) => keys.stateOf(key, T0 + 1000))).toEqual(["verifying", "active"]);
    expect(after.map((key) => keys.stateOf(key, T0 + 1000 + keys.VERIFY_GRACE_MS))).toEqual(["retired", "active"]);
    const again = await keys.rotateSigningKeys(T0 + 2000 + keys.VERIFY_GRACE_MS);
    expect((await keys.signingKeys(T0 + 2000 + keys.VERIFY_GRACE_MS)).map((key) => key.kid)).not.toContain(first!.kid);
    expect(again.verifying).toHaveLength(1);
  });

  it("with BOT_AUTH_SECRET, seal keys so the store alone cannot open them (T2.3)", async () => {
    vi.stubEnv("BOT_AUTH_SECRET", "a long secret only the server has");
    const keys = await load();
    const [key] = await keys.signingKeys(T0);
    expect(key!.sealed).toMatch(/^env:/);
    expect((await keys.openKey(key!))?.byteLength).toBe(32);
    vi.stubEnv("BOT_AUTH_SECRET", "another secret");
    expect(await keys.openKey(key!)).toBeNull();
    vi.stubEnv("BOT_AUTH_SECRET", "");
    expect(await keys.openKey(key!)).toBeNull();
  });
});
