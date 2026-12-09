import { beforeEach, describe, expect, it, vi } from "vitest";

/** Pairing a charm with a code shown on its screen (plan C2.2). */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
});

const MAC = "AA:BB:CC:DD:EE:01";
const CLIENT = "client-uuid-1";
const T0 = Date.parse("2026-12-03T10:00:00Z");

describe("charm pairing", () => {
  it("shows a six-digit code, reused while it is fresh, and waits for it", async () => {
    const pairing = await import("../agent/lib/charm/pairing");
    const first = await pairing.startPairing(MAC, CLIENT, T0);
    expect(first.code).toMatch(/^\d{6}$/);
    expect(first.challenge).toMatch(/^[0-9a-f]{32}$/);
    expect((await pairing.startPairing(MAC, CLIENT, T0 + 60_000)).code).toBe(first.code);
    expect(await pairing.activationState(MAC, CLIENT, T0 + 1_000)).toBe("pending");
    expect(await pairing.activationState(MAC, "other-client", T0 + 1_000)).toBe("unknown");
    expect(await pairing.activationState(MAC, CLIENT, T0 + pairing.CODE_LIFE_MS)).toBe("unknown");
  });

  it("pairs the board when the owner types its code, once", async () => {
    const pairing = await import("../agent/lib/charm/pairing");
    const devices = await import("../agent/lib/charm/devices");
    const { code } = await pairing.startPairing(MAC, CLIENT, T0);
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    const device = await pairing.claimCode({ workspaceId: "acme", code: spaced, name: "Keychain", by: "owner", now: T0 + 5_000 });
    expect(device).toMatchObject({ workspaceId: "acme", name: "Keychain", deviceId: MAC });
    expect(await pairing.activationState(MAC, CLIENT, T0 + 6_000)).toBe("paired");
    expect((await devices.deviceForBoard(MAC, CLIENT))?.record.id).toBe(device!.id);
    expect(await pairing.claimCode({ workspaceId: "globex", code, name: "Mine now", by: "x", now: T0 + 7_000 })).toBeNull();
  });

  it("refuses wrong, short and expired codes", async () => {
    const pairing = await import("../agent/lib/charm/pairing");
    const { code } = await pairing.startPairing(MAC, CLIENT, T0);
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, "0");
    expect(await pairing.claimCode({ workspaceId: "acme", code: wrong, name: "", by: "o", now: T0 })).toBeNull();
    expect(await pairing.claimCode({ workspaceId: "acme", code: "123", name: "", by: "o", now: T0 })).toBeNull();
    expect(await pairing.claimCode({ workspaceId: "acme", code, name: "", by: "o", now: T0 + pairing.CODE_LIFE_MS + 1 })).toBeNull();
  });

  it("gives a new code once the old one is nearly spent, or to a re-flashed board", async () => {
    const pairing = await import("../agent/lib/charm/pairing");
    const first = await pairing.startPairing(MAC, CLIENT, T0);
    const late = await pairing.startPairing(MAC, CLIENT, T0 + pairing.CODE_LIFE_MS - 30_000);
    expect(late.expiresAt).toBeGreaterThan(first.expiresAt);
    const reflashed = await pairing.startPairing(MAC, "new-client", T0 + 1_000);
    expect(reflashed.clientId).toBe("new-client");
  });
  it("finishes a claim that stopped half-way, and leaves one that is still running", async () => {
    const pairing = await import("../agent/lib/charm/pairing");
    const devices = await import("../agent/lib/charm/devices");
    const store = await import("../agent/lib/store");
    const pending = await pairing.startPairing(MAC, CLIENT, T0);
    // A claim whose process died after its marker and before the device.
    await store.createDoc(`charm/claimed/${pending.code}-${pending.challenge}.json`, { workspaceId: "acme", at: new Date(T0 + 1_000).toISOString() });
    expect(await pairing.claimCode({ workspaceId: "acme", code: pending.code, name: "Keychain", by: "owner", now: T0 + 2_000 })).toBeNull();
    expect(await pairing.claimCode({ workspaceId: "globex", code: pending.code, name: "Theirs", by: "x", now: T0 + 60_000 })).toBeNull();
    const device = await pairing.claimCode({ workspaceId: "acme", code: pending.code, name: "Keychain", by: "owner", now: T0 + 60_000 });
    expect(device).toMatchObject({ workspaceId: "acme", name: "Keychain" });
    expect(await devices.pairedDevice(MAC, CLIENT)).toMatchObject({ id: device!.id });
  });
  it("lets one of two retries take a stalled claim over, so the board gets one device", async () => {
    const pairing = await import("../agent/lib/charm/pairing");
    const devices = await import("../agent/lib/charm/devices");
    const store = await import("../agent/lib/store");
    const pending = await pairing.startPairing(MAC, CLIENT, T0);
    await store.createDoc(`charm/claimed/${pending.code}-${pending.challenge}.json`, { workspaceId: "acme", at: new Date(T0 + 1_000).toISOString() });
    const claim = () => pairing.claimCode({ workspaceId: "acme", code: pending.code, name: "Keychain", by: "owner", now: T0 + 60_000 });
    await Promise.all([claim(), claim()]);
    expect(await devices.listDevices("acme")).toHaveLength(1);
  });

  it("pairs the board the Mac app names, once it has asked, and gives it back when set up again", async () => {
    const pairing = await import("../agent/lib/charm/pairing");
    const pair = (workspaceId: string, clientId = CLIENT, now = T0 + 5_000) => pairing.pairBoard({ workspaceId, deviceId: MAC.toLowerCase(), clientId, name: "Desk", by: "client:mac", now });
    expect(await pair("acme")).toBe("waiting");
    await pairing.startPairing(MAC, CLIENT, T0);
    expect(await pair("acme", "someone-else")).toBe("waiting");
    const first = await pair("acme");
    expect(first).toMatchObject({ already: false, device: { workspaceId: "acme", name: "Desk" } });
    expect(await pair("acme")).toMatchObject({ already: true, device: { id: (first as { device: { id: string } }).device.id } });
    expect(await pair("globex")).toBeNull();
    expect(await pairing.activationState(MAC, CLIENT, T0 + 6_000)).toBe("paired");
  });
});
