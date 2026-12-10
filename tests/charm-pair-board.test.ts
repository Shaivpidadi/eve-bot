import { beforeEach, describe, expect, it, vi } from "vitest";

/** The Mac app pairs the charm it set up over Bluetooth (decision 0006). */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
});

const MAC = "AA:BB:CC:DD:EE:07";
const CLIENT = "5f0e6c1a-1111-4b2b-9c9c-012345678907";

describe("POST /bot/v1/charm/devices/board", () => {
  it("answers 202 until the charm asks, 201 when paired, 200 again, 400 for a malformed identity", async () => {
    const { charmPairBoard } = await import("../agent/lib/charm/routes");
    const { startPairing } = await import("../agent/lib/charm/pairing");
    const access = { workspaceId: "acme", user: "client:app" } as Parameters<typeof charmPairBoard>[0];
    const call = (body: unknown) => charmPairBoard(access, new Request("http://hub/bot/v1/charm/devices/board", { method: "POST", body: JSON.stringify(body) }));
    expect((await call({ deviceId: MAC, clientId: CLIENT, name: "Desk" })).status).toBe(202);
    await startPairing(MAC, CLIENT);
    const paired = await call({ deviceId: MAC, clientId: CLIENT, name: "Desk" });
    expect(paired.status).toBe(201);
    expect(await paired.json()).toMatchObject({ device: { name: "Desk", deviceId: MAC }, already: false });
    expect((await call({ deviceId: MAC, clientId: CLIENT, name: "Desk" })).status).toBe(200);
    expect((await call({ deviceId: "not-a-mac", clientId: CLIENT })).status).toBe(400);
    expect((await call({ deviceId: MAC, clientId: "a\nb" })).status).toBe(400);   // not a 500 from building headers
    expect((await call({ deviceId: 7, clientId: CLIENT })).status).toBe(400);
  });

  it("is open to an API token with charms:write and no other", async () => {
    const { scopeFor } = await import("../agent/lib/route-scopes");
    expect(scopeFor("POST", "/bot/v1/charm/devices/board")).toBe("charms:write");
    expect(scopeFor("GET", "/bot/v1/charm/devices")).toBe("charms:write");
  });
  it("marks the charm connected when its gateway starts a session, so the app can say it is ready", async () => {
    const devices = await import("../agent/lib/charm/devices");
    const { charmSession } = await import("../agent/lib/charm/routes");
    await devices.addDevice({ workspaceId: "acme", deviceId: MAC, clientId: CLIENT, name: "Desk", by: "owner" });
    expect((await devices.listDevices("acme"))[0]?.connectedAt).toBeUndefined();
    const { token } = (await devices.deviceForBoard(MAC, CLIENT))!;
    const response = await charmSession(new Request("http://127.0.0.1:4274/bot/v1/charm/session", { method: "POST", headers: { authorization: `Bearer ${token}` } }));
    expect(response.status).toBe(200);
    expect(Date.parse((await devices.listDevices("acme"))[0]?.connectedAt ?? "")).toBeGreaterThan(0);
  });
  it("keeps the battery its gateway passes on, for the app's charm card", async () => {
    const devices = await import("../agent/lib/charm/devices");
    const { charmBattery } = await import("../agent/lib/charm/routes");
    await devices.addDevice({ workspaceId: "acme", deviceId: MAC, clientId: CLIENT, name: "Desk", by: "owner" });
    const { token } = (await devices.deviceForBoard(MAC, CLIENT))!;
    const post = (body: unknown, auth = `Bearer ${token}`) => charmBattery(new Request("http://127.0.0.1:4274/bot/v1/charm/battery", { method: "POST", headers: { authorization: auth }, body: JSON.stringify(body) }));
    expect((await post({ level: 41 }, "Bearer bdv.nope")).status).toBe(401);
    expect((await post({ level: "full" })).status).toBe(400);
    expect((await post({ level: 140, charging: true })).status).toBe(200);
    expect((await devices.listDevices("acme"))[0]?.battery).toMatchObject({ level: 100, charging: true });
  });
  it("marks it connected when it checks in at boot, which is what a charm just set up does first", async () => {
    const devices = await import("../agent/lib/charm/devices");
    const { otaAnswer } = await import("../agent/lib/charm/ota");
    await devices.addDevice({ workspaceId: "acme", deviceId: MAC, clientId: CLIENT, name: "Desk", by: "owner" });
    const at = Date.parse("2026-12-09T10:00:00Z");
    expect(await otaAnswer({ deviceId: MAC, clientId: CLIENT }, "ws://hub/charm/v1/ws", at)).toHaveProperty("websocket");
    expect((await devices.listDevices("acme"))[0]?.connectedAt).toBe(new Date(at).toISOString());
    // The next boot, seconds later, is noted too: the app waits for the check after its set-up.
    await otaAnswer({ deviceId: MAC, clientId: CLIENT }, "ws://hub/charm/v1/ws", at + 5_000);
    expect((await devices.listDevices("acme"))[0]?.connectedAt).toBe(new Date(at + 5_000).toISOString());
  });
});
