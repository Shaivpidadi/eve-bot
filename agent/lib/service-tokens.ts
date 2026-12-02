import { randomUUID } from "node:crypto";

import { decodeProtectedHeader, jwtVerify, SignJWT } from "jose";

import { isScope, readClient, type ClientRecord, type Scope } from "./service-auth";
import { MAX_TTL_S, openKey, signingKeys, SKEW_S, stateOf } from "./signing-keys";

/**
 * Short-lived API tokens (plan T3): an HS256 JWT for one client, one
 * workspace and some scopes, that dies in minutes. Only this server mints and
 * verifies them, so clients refresh from `expiresIn`, never from comparing
 * `exp` with their own clock.
 */
export const ISSUER = "eve-bot";
export const AUDIENCE = "bot/v1";
export const DEFAULT_TTL_S = 5 * 60;
/** How long a client's record (disabled or not) is trusted between reads. */
export const CLIENT_CACHE_MS = 30_000;

export interface MintedToken {
  readonly token: string;
  readonly expiresIn: number;
  readonly scopes: readonly Scope[];
}

export interface TokenAccess {
  readonly clientId: string;
  readonly workspaceId: string;
  readonly scopes: readonly Scope[];
  /** When the token stops verifying (its `exp` plus the allowed skew), in ms. */
  readonly expiresAt: number;
}

/** A token for `client`, with the scopes asked for (all of the client's when none are). */
export async function mintToken(client: ClientRecord, options: { scopes?: readonly string[]; ttlS?: number; now?: number } = {}): Promise<MintedToken> {
  const now = options.now ?? Date.now();
  const asked = options.scopes ?? client.scopes;
  const scopes = client.scopes.filter((scope) => asked.includes(scope));
  if (scopes.length === 0) throw new Error("None of the scopes asked for are this client's.");
  const ttl = Math.max(30, Math.min(options.ttlS ?? DEFAULT_TTL_S, MAX_TTL_S));
  const active = (await signingKeys(now)).find((key) => stateOf(key, now) === "active");
  const secret = active === undefined ? null : await openKey(active);
  if (active === undefined || secret === null) throw new Error("No signing key can be opened here; check BOT_AUTH_SECRET.");
  const iat = Math.floor(now / 1000);
  const token = await new SignJWT({ ws: client.workspaceId, scope: scopes.join(" ") })
    .setProtectedHeader({ alg: "HS256", kid: active.kid, typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(client.id)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ttl)
    .setJti(randomUUID())
    .sign(secret);
  return { token, expiresIn: ttl, scopes };
}

/** Whether a bearer value is shaped like one of these tokens (three base64url parts). */
export const looksLikeToken = (value: string): boolean => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value);

const clients = new Map<string, { readonly record: ClientRecord | null; readonly at: number }>();

async function client(id: string, now: number): Promise<ClientRecord | null> {
  const cached = clients.get(id);
  if (cached !== undefined && now - cached.at < CLIENT_CACHE_MS) return cached.record;
  const record = await readClient(id);
  clients.set(id, { record, at: now });
  return record;
}

/** What a token grants, or null for anything wrong with it: no hint which part failed. */
export async function verifyToken(token: string, now = Date.now()): Promise<TokenAccess | null> {
  try {
    const header = decodeProtectedHeader(token);
    if (header.alg !== "HS256" || typeof header.kid !== "string") return null;
    const key = (await signingKeys(now)).find((candidate) => candidate.kid === header.kid && stateOf(candidate, now) !== "retired");
    const secret = key === undefined ? null : await openKey(key);
    if (secret === null) return null;
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"], issuer: ISSUER, audience: AUDIENCE, clockTolerance: SKEW_S, currentDate: new Date(now) });
    if (typeof payload.sub !== "string" || typeof payload.ws !== "string" || typeof payload.scope !== "string") return null;
    const record = await client(payload.sub, now);
    if (record === null || record.disabled || record.workspaceId !== payload.ws) return null;
    const scopes = payload.scope.split(" ").filter(isScope);
    if (scopes.some((scope) => !record.scopes.includes(scope))) return null;
    const expiresAt = ((payload.exp ?? 0) + SKEW_S) * 1000;
    return { clientId: record.id, workspaceId: record.workspaceId, scopes, expiresAt };
  } catch {
    return null;
  }
}

/**
 * Whether a token already let in still holds, for requests that outlive their
 * start (a room stream): not expired, and its client, read fresh from the
 * store, still enabled, in the same workspace and with the same scopes.
 */
export async function stillGranted(access: TokenAccess, now = Date.now()): Promise<boolean> {
  if (now >= access.expiresAt) return false;
  const record = await readClient(access.clientId).catch(() => null);
  clients.set(access.clientId, { record, at: now });
  return record !== null && !record.disabled && record.workspaceId === access.workspaceId && access.scopes.every((scope) => record.scopes.includes(scope));
}

/** For tests: forget cached client records. */
export function forgetClients(): void {
  clients.clear();
}
