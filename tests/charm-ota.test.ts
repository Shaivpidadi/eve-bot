import { beforeEach, describe, expect, it, vi } from "vitest";

/** The charm's check-version answer (plan C2.2). */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
});

const BOARD = { deviceId: "AA:BB:CC:DD:EE:01", clientId: "5f0e6c1a-1111-4b2b" };
const T0 = Date.parse("2026-12-03T10:00:00Z");

describe("charm check-version", () => {
  it("reads the board's identity headers, refusing odd ones", async () => {
    const { boardHeaders } = await import("../agent/lib/charm/ota");
    expect(boardHeaders(new Headers({ "Device-Id": BOARD.deviceId, "Client-Id": BOARD.clientId }))).toEqual(BOARD);
    expect(boardHeaders(new Headers({ "Device-Id": "not-a-mac", "Client-Id": BOARD.clientId }))).toBeNull();
    expect(boardHeaders(new Headers({ "Device-Id": BOARD.deviceId }))).toBeNull();
  });

  it("points the board at this host on Vercel and behind HTTPS, and at the local socket server on the home network", async () => {
    const { socketUrl } = await import("../agent/lib/charm/ota");
    const behindProxy = new Request("http://127.0.0.1:4274/bot/v1/charm/ota", { headers: { "x-forwarded-host": "bot.example.com", "x-forwarded-proto": "https" } });
    expect(socketUrl(behindProxy, { VERCEL: "1" })).toBe("wss://bot.example.com/charm/v1/ws");
    // Behind HTTPS (Tailscale Funnel, a tunnel) the socket is on the same address, on its own path: Funnel opens only 443, 8443 and 10000.
    expect(socketUrl(behindProxy, {})).toBe("wss://bot.example.com/charm/v1/ws");
    expect(socketUrl(new Request("http://127.0.0.1:3000/bot/v1/charm/ota", { headers: { host: "studio.tail1234.ts.net" } }), {})).toBe("wss://studio.tail1234.ts.net/charm/v1/ws");
    expect(socketUrl(new Request("http://mac.tailnet.ts.net:3000/bot/v1/charm/ota"), {})).toBe("ws://mac.tailnet.ts.net:4275/charm/v1/ws");
    // A malformed Host header falls back to the request's own host, never a 500.
    expect(socketUrl(new Request("http://192.168.1.5:3000/bot/v1/charm/ota", { headers: { "x-forwarded-host": "bad host/[" } }), {})).toBe("ws://192.168.1.5:4275/charm/v1/ws");
  });

  it("shows an unknown board a code, then hands it its socket and token once paired", async () => {
    const { otaAnswer } = await import("../agent/lib/charm/ota");
    const { claimCode } = await import("../agent/lib/charm/pairing");
    const first = await otaAnswer(BOARD, "ws://h:4275/charm/v1/ws", T0, "UTC");
    expect(first).toMatchObject({ server_time: { timestamp: T0, timezone_offset: 0 }, activation: { timeout_ms: 600_000 } });
    expect(first).not.toHaveProperty("websocket");
    expect(first).not.toHaveProperty("mqtt");
    const { code, challenge } = first.activation as { code: string; challenge: string };
    expect(challenge).toMatch(/^[0-9a-f]{32}$/);
    await claimCode({ workspaceId: "acme", code, name: "Keychain", by: "owner", now: T0 + 1_000 });
    const second = await otaAnswer(BOARD, "ws://h:4275/charm/v1/ws", T0 + 2_000, "UTC");
    expect(second).toMatchObject({ websocket: { url: "ws://h:4275/charm/v1/ws", version: 1 } });
    expect((second.websocket as { token: string }).token).toMatch(/^bdv\.acme\./);
    expect(second).not.toHaveProperty("activation");
    expect(second).not.toHaveProperty("firmware");
  });

  it("sets the board's clock in the owner's timezone, summer time included", async () => {
    const { zoneOffset } = await import("../agent/lib/charm/ota");
    expect(zoneOffset("America/New_York", T0)).toBe(-300);
    expect(zoneOffset("America/New_York", Date.parse("2026-07-01T12:00:00Z"))).toBe(-240);
    expect(zoneOffset("Asia/Kolkata", T0)).toBe(330);
    expect(zoneOffset("UTC", T0)).toBe(0);
    expect(zoneOffset("Not/AZone", T0)).toBe(0);
  });
});
