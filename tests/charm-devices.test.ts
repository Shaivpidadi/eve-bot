import { beforeEach, describe, expect, it, vi } from "vitest";

/** Paired charms and their tokens (plan C2.1). */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
});

const MAC = "AA:BB:CC:DD:EE:01";
const CLIENT = "5f0e6c1a-1111-4b2b-9c9c-0123456789ab";

async function paired() {
  const devices = await import("../agent/lib/charm/devices");
  const added = await devices.addDevice({ workspaceId: "acme", deviceId: MAC, clientId: CLIENT, name: "Keychain", by: "owner" });
  return { devices, added };
}

describe("charm devices", () => {
  it("keeps a new charm's place at 0 in an empty room, so its next session is not its first", async () => {
    const { devices, added } = await paired();
    expect(await devices.noteHeard("acme", added.id, 0)).toBe(0);
    expect(await devices.noteHeard("acme", added.id, 0)).toBeNull();
  });

  it("move the charm's place only forward in a room, and start it over when the room is started over", async () => {
    const { devices, added } = await paired();
    expect(await devices.noteHeard("acme", added.id, 7000)).toBe(7000);
    expect(await devices.noteHeard("acme", added.id, 6000)).toBeNull();   // never back, in the same room
    // The room was started over (generation 1): its stream begins again, and so does the place in it.
    expect(await devices.noteHeard("acme", added.id, 12, 1)).toBe(12);
    const record = (await devices.verifyDeviceToken((await devices.deviceForBoard(MAC, CLIENT))!.token))!;
    expect(devices.heardIn(record, 1)).toBe(12);
    expect(devices.heardIn(record, 2)).toBeNull();
  });


  it("say whether any charm is paired, so npm start opens the charm's port only then", async () => {
    const before = await import("../agent/lib/charm/devices");
    expect(await before.anyCharmPaired()).toBe(false);
    const { devices, added } = await paired();
    expect(await devices.anyCharmPaired()).toBe(true);
    await devices.revokeDevice("acme", added.id);
    expect(await devices.anyCharmPaired()).toBe(false);
  });


  it("hand the token back to the same board on every check, never to another Client-Id", async () => {
    const { devices, added } = await paired();
    const first = await devices.deviceForBoard(MAC, CLIENT);
    expect(first?.record.id).toBe(added.id);
    expect(first?.token).toMatch(/^bdv\.acme\.dev_[a-z0-9]+\.[\w-]{32}$/);
    expect((await devices.deviceForBoard(MAC.toLowerCase(), CLIENT))?.token).toBe(first?.token);
    expect(await devices.deviceForBoard(MAC, "another-client")).toBeNull();
    expect(await devices.deviceForBoard("AA:BB:CC:DD:EE:02", CLIENT)).toBeNull();
  });

  it("verify their own token only, and keep the secret parts out of what is listed", async () => {
    const { devices, added } = await paired();
    const { token } = (await devices.deviceForBoard(MAC, CLIENT))!;
    expect((await devices.verifyDeviceToken(token))?.id).toBe(added.id);
    expect(await devices.verifyDeviceToken(`${token}x`)).toBeNull();
    expect(await devices.verifyDeviceToken(token.replace(".acme.", ".globex."))).toBeNull();
    expect(await devices.verifyDeviceToken("bdv.acme.not_a_device.x")).toBeNull();
    const listed = JSON.stringify(await devices.listDevices("acme"));
    expect(listed).toContain("Keychain");
    expect(listed).not.toContain(CLIENT);
    expect(listed).not.toContain("sealedToken");
  });

  it("stop at once when revoked, and send the board back to pairing", async () => {
    const { devices, added } = await paired();
    const { token } = (await devices.deviceForBoard(MAC, CLIENT))!;
    const auth = await import("../agent/lib/service-auth");
    expect((await auth.readClient(added.apiClientId))?.scopes).toEqual(["rooms:read", "rooms:write"]);
    expect((await devices.revokeDevice("acme", added.id))?.revoked).toBe(true);
    expect(await devices.verifyDeviceToken(token)).toBeNull();
    expect((await auth.readClient(added.apiClientId))?.disabled).toBe(true);
    expect(await devices.deviceForBoard(MAC, CLIENT)).toBeNull();
    expect(await devices.revokeDevice("acme", "dev_missing")).toBeNull();
  });

  it("remember how far the charm has heard, only ever forward", async () => {
    const { devices, added } = await paired();
    expect(await devices.noteHeard("acme", added.id, 12)).toBe(12);
    expect(await devices.noteHeard("acme", added.id, 5)).toBeNull();
    expect((await devices.deviceForBoard(MAC, CLIENT))?.record.heard).toBe(12);
  });

  it("move a board paired again to its newest record, and rename", async () => {
    const { devices, added } = await paired();
    const first = (await devices.deviceForBoard(MAC, CLIENT))!.token;
    const again = await devices.addDevice({ workspaceId: "acme", deviceId: MAC, clientId: CLIENT, name: "", by: "owner" });
    expect(await devices.verifyDeviceToken(first)).toBeNull();   // the older token stops: only the newest works
    expect(again.name).toBe("Charm");
    expect((await devices.deviceForBoard(MAC, CLIENT))?.record.id).toBe(again.id);
    await devices.revokeDevice("acme", added.id);
    expect((await devices.deviceForBoard(MAC, CLIENT))?.record.id).toBe(again.id);
    expect((await devices.renameDevice("acme", again.id, " Pocket "))?.name).toBe("Pocket");
  });
});

describe("the board's language", () => {
  it("keeps the primary part of what the boot check says, and nothing that is not a language", async () => {
    const { languageOf } = await import("../agent/lib/charm/devices");
    expect(languageOf("en-US")).toBe("en");
    expect(languageOf("zh_CN")).toBe("zh");
    expect(languageOf("pt")).toBe("pt");
    expect(languageOf("en; rm -rf")).toBeNull();
    expect(languageOf(42)).toBeNull();
  });
});
