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
  });

  it("is open to an API token with charms:write and no other", async () => {
    const { scopeFor } = await import("../agent/lib/route-scopes");
    expect(scopeFor("POST", "/bot/v1/charm/devices/board")).toBe("charms:write");
    expect(scopeFor("GET", "/bot/v1/charm/devices")).toBe("charms:write");
  });
});
