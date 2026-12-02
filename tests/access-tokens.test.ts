import { beforeEach, describe, expect, it, vi } from "vitest";

/** authenticate() with API tokens (plan T3.2): verified, scoped, and never a way around the fences. */
beforeEach(() => {
  vi.resetModules();
  for (const name of ["VERCEL", "BOT_CONSOLE_TOKEN", "BOT_CONSOLE_TOKENS", "BOT_CONSOLE_OPEN", "BOT_AUTH_SECRET"]) vi.stubEnv(name, "");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
});

const call = (method: string, path: string, token: string) => new Request(`http://bot.local${path}`, { method, headers: { authorization: `Bearer ${token}` } });

async function token(scopes: string[]) {
  const auth = await import("../agent/lib/service-auth");
  const tokens = await import("../agent/lib/service-tokens");
  const { client } = await auth.createClient({ workspaceId: "acme", name: "ci", scopes: scopes as never, by: "owner" });
  return { id: client.id, token: (await tokens.mintToken((await auth.readClient(client.id))!)).token, auth };
}

describe("API tokens at the gate", () => {
  it("open their own workspace, for the routes their scopes cover, as a non-owner", async () => {
    const { authenticate } = await import("../agent/lib/access");
    const { id, token: t } = await token(["rooms:write", "team:read"]);
    expect(await authenticate(call("POST", "/bot/v1/rooms/desk/messages", t))).toMatchObject({ ok: true, access: { workspaceId: "acme", owner: false, user: `client:${id}` } });
    expect(await authenticate(call("GET", "/bot/v1/state", t))).toMatchObject({ ok: true });
  });

  it("are refused 403 outside their scopes and on console-only routes", async () => {
    const { authenticate } = await import("../agent/lib/access");
    const { token: t } = await token(["team:read"]);
    expect(await authenticate(call("POST", "/bot/v1/rooms/desk/messages", t))).toEqual({ ok: false, status: 403, error: "forbidden" });
    expect(await authenticate(call("PUT", "/bot/v1/settings", t))).toEqual({ ok: false, status: 403, error: "forbidden" });
  });

  it("are refused 401 when forged, even on an open dev server that would let anyone in", async () => {
    const { authenticate } = await import("../agent/lib/access");
    const { token: t } = await token(["team:read"]);
    const [h, b] = t.split(".");
    expect(await authenticate(call("GET", "/bot/v1/state", `${h}.${b}.AAAA`))).toEqual({ ok: false, status: 401, error: "unauthorized" });
  });

  it("stop at once for a disabled client's next request after the cache window", async () => {
    const { authenticate } = await import("../agent/lib/access");
    const { forgetClients } = await import("../agent/lib/service-tokens");
    const { token: t, auth, id } = await token(["team:read"]);
    await auth.disableClient("acme", id);
    forgetClients();
    expect(await authenticate(call("GET", "/bot/v1/state", t))).toMatchObject({ ok: false, status: 401 });
  });

  it("leave console tokens as they were", async () => {
    vi.stubEnv("BOT_CONSOLE_TOKEN", "top-secret");
    const { authenticate } = await import("../agent/lib/access");
    expect(await authenticate(call("PUT", "/bot/v1/settings", "top-secret"))).toMatchObject({ ok: true, access: { owner: true } });
  });
});
