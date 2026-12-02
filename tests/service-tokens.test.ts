import { SignJWT, UnsecuredJWT } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** API tokens (plan T3.1, T3.2): what verifies and everything that must not. */
beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("BOT_STORE", "memory");
  vi.stubEnv("BOT_COMPUTER_KEY", "k".repeat(40));
  vi.stubEnv("BOT_AUTH_SECRET", "");
});

const T0 = Date.parse("2026-12-01T12:00:00Z");

async function setup() {
  const auth = await import("../agent/lib/service-auth");
  const tokens = await import("../agent/lib/service-tokens");
  const keys = await import("../agent/lib/signing-keys");
  const { client } = await auth.createClient({ workspaceId: "acme", name: "ci", scopes: ["rooms:write", "team:read"], by: "owner" });
  const record = (await auth.readClient(client.id))!;
  return { auth, tokens, keys, record };
}

describe("API tokens", () => {
  it("verify within their life (with 30 s skew) and not after", async () => {
    const { tokens, record } = await setup();
    const minted = await tokens.mintToken(record, { now: T0 });
    expect(minted.expiresIn).toBe(300);
    expect(await tokens.verifyToken(minted.token, T0 + 1000)).toEqual({ clientId: record.id, workspaceId: "acme", scopes: ["rooms:write", "team:read"], expiresAt: T0 + 330_000 });
    expect(await tokens.verifyToken(minted.token, T0 + 320_000)).not.toBeNull();
    expect(await tokens.verifyToken(minted.token, T0 + 331_000)).toBeNull();
  });

  it("carry only the scopes asked for, and cap their life at 15 minutes", async () => {
    const { tokens, record } = await setup();
    const narrow = await tokens.mintToken(record, { scopes: ["team:read", "hands:mac"], ttlS: 86_400, now: T0 });
    expect(narrow).toMatchObject({ scopes: ["team:read"], expiresIn: 900 });
    await expect(tokens.mintToken(record, { scopes: ["hands:mac"], now: T0 })).rejects.toThrow("None of the scopes");
  });

  it("refuse tampering, alg none, another audience, an unknown kid, and a foreign key", async () => {
    const { tokens, record } = await setup();
    const { token } = await tokens.mintToken(record, { now: T0 });
    const [head, body, sig] = token.split(".");
    const claims = JSON.parse(Buffer.from(body!, "base64url").toString());
    const forged = Buffer.from(JSON.stringify({ ...claims, ws: "globex" })).toString("base64url");
    expect(await tokens.verifyToken(`${head}.${forged}.${sig}`, T0)).toBeNull();
    const none = new UnsecuredJWT({ ...claims }).encode();
    expect(await tokens.verifyToken(none, T0)).toBeNull();
    const kid = JSON.parse(Buffer.from(head!, "base64url").toString()).kid;
    const foreign = new TextEncoder().encode("x".repeat(32));
    const sign = (aud: string, useKid: string, key: Uint8Array) =>
      new SignJWT({ ws: "acme", scope: "team:read" }).setProtectedHeader({ alg: "HS256", kid: useKid }).setIssuer("eve-bot").setAudience(aud).setSubject(record.id).setIssuedAt(T0 / 1000).setExpirationTime(T0 / 1000 + 60).sign(key);
    expect(await tokens.verifyToken(await sign("bot/v1", kid, foreign), T0)).toBeNull();
    expect(await tokens.verifyToken(await sign("bot/v1", "key_nope", foreign), T0)).toBeNull();
    expect(await tokens.verifyToken("not.a.token", T0)).toBeNull();
  });

  it("stop working for a disabled client within the cache window", async () => {
    const { auth, tokens, record } = await setup();
    const { token } = await tokens.mintToken(record, { now: T0 });
    expect(await tokens.verifyToken(token, T0)).not.toBeNull();
    await auth.disableClient("acme", record.id);
    expect(await tokens.verifyToken(token, T0 + 1000)).not.toBeNull();
    expect(await tokens.verifyToken(token, T0 + 31_000)).toBeNull();
  });

  it("keep verifying across a key rotation until they expire", async () => {
    const { tokens, keys, record } = await setup();
    const before = await tokens.mintToken(record, { now: T0 });
    await keys.rotateSigningKeys(T0 + 1000);
    const after = await tokens.mintToken(record, { now: T0 + 2000 });
    expect(await tokens.verifyToken(before.token, T0 + 3000)).not.toBeNull();
    expect(await tokens.verifyToken(after.token, T0 + 3000)).not.toBeNull();
    expect(before.token.split(".")[0]).not.toBe(after.token.split(".")[0]);
  });
});
