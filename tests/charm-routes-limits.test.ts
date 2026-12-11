import { beforeEach, describe, expect, it, vi } from "vitest";

/** How often the gateway may call for its boards. */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
});

const pair = async (devices: typeof import("../agent/lib/charm/devices"), n: number) => {
  const mac = `AA:BB:CC:DD:EE:0${n}`;
  const client = `5f0e6c1a-1111-4b2b-9c9c-01234567890${n}`;
  await devices.addDevice({ workspaceId: "acme", deviceId: mac, clientId: client, name: `Charm ${n}`, by: "owner" });
  return (await devices.deviceForBoard(mac, client))!.token;
};

describe("charm heard limits", () => {
  it("gives each board its own 30 a minute, though the gateway calls for all of them from one address", async () => {
    const devices = await import("../agent/lib/charm/devices");
    const { charmHeard } = await import("../agent/lib/charm/routes");
    const tokens = [await pair(devices, 1), await pair(devices, 2)];
    const heard = (token: string) =>
      charmHeard(new Request("http://127.0.0.1:4274/bot/v1/charm/heard", { method: "POST", headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "127.0.0.1" }, body: JSON.stringify({ cursor: 1 }) }));
    const statuses: number[][] = [[], []];
    for (let i = 0; i < 31; i += 1) for (const [k, token] of tokens.entries()) statuses[k]!.push((await heard(token)).status);
    // 30 each went through (60 from the one address); each board's 31st is its own limit.
    for (const s of statuses) expect([s.slice(0, 30).every((x) => x === 200), s[30]]).toEqual([true, 429]);
  });
});
