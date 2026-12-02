import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Room streams opened with an API token end when it expires or its client is disabled (security finding eve-bot-2/1). */
beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: Date.parse("2026-12-01T12:00:00Z") });
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
  vi.stubEnv("BOT_AUTH_SECRET", "");
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup(ttlS = 300) {
  const auth = await import("../agent/lib/service-auth");
  const tokens = await import("../agent/lib/service-tokens");
  const guard = await import("../agent/lib/stream-guard");
  const { client } = await auth.createClient({ workspaceId: "acme", name: "reader", scopes: ["rooms:read"], by: "owner" });
  const { token } = await tokens.mintToken((await auth.readClient(client.id))!, { ttlS });
  const granted = (await tokens.verifyToken(token))!;
  const access = { workspaceId: "acme", user: `client:${client.id}`, profile: { name: client.id, avatarUrl: null, source: "none" as const }, owner: false, token: granted };
  return { auth, tokens, guard, access, id: client.id };
}

describe("guardStream", () => {
  it("ends the stream when the token expires (exp plus 30 s skew), not before", async () => {
    const { guard, access } = await setup(60);
    const lost = vi.fn();
    guard.guardStream(access, lost);
    await vi.advanceTimersByTimeAsync(89_000);
    expect(lost).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("ends an idle stream within 30 s of the client being disabled", async () => {
    const { auth, guard, access, id } = await setup();
    const lost = vi.fn();
    guard.guardStream(access, lost);
    await vi.advanceTimersByTimeAsync(5_000);
    await auth.disableClient("acme", id);
    await vi.advanceTimersByTimeAsync(guard.RECHECK_MS);
    expect(lost).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * guard.RECHECK_MS);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("keeps a healthy stream open, and stops watching once told", async () => {
    const { guard, access } = await setup();
    const lost = vi.fn();
    const stop = guard.guardStream(access, lost);
    await vi.advanceTimersByTimeAsync(4 * guard.RECHECK_MS);
    expect(lost).not.toHaveBeenCalled();
    stop();
    await vi.advanceTimersByTimeAsync(400_000);
    expect(lost).not.toHaveBeenCalled();
  });

  it("does nothing for console callers, who hold no API token", async () => {
    const { guard, access } = await setup();
    const lost = vi.fn();
    guard.guardStream({ ...access, token: undefined }, lost);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(lost).not.toHaveBeenCalled();
  });

  it("stillGranted refuses a client whose scopes no longer cover the token", async () => {
    const { tokens, access } = await setup();
    expect(await tokens.stillGranted(access.token)).toBe(true);
    expect(await tokens.stillGranted({ ...access.token, scopes: ["rooms:read", "team:write"] })).toBe(false);
    expect(await tokens.stillGranted({ ...access.token, workspaceId: "globex" })).toBe(false);
  });
});
