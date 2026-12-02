import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { newId } from "./ids";
import { readDoc, updateDoc } from "./store";

/**
 * The keys API tokens are signed with (plan T2): one `active` key signs; a
 * rotated-out key stays `verifying` long enough for every token it signed to
 * expire, so rotating never signs anyone out; after that it is `retired`.
 * The console's own sign-in (its cookie) does not use these keys at all.
 *
 * Each key's secret is sealed. By default with the deployment's sealing key
 * (`./seal`), which lives in the same store, so whoever can read the store
 * can mint tokens (as for connector secrets). With `BOT_AUTH_SECRET` set, they
 * are sealed with a key derived from it instead, and a copy of the store alone
 * can neither verify nor mint.
 */
export const KEYS_DOC = "auth/keys.json";
/** The longest a token lives, and the clock skew allowed between instances. */
export const MAX_TTL_S = 15 * 60;
export const SKEW_S = 30;
/** How long a rotated-out key keeps verifying. */
export const VERIFY_GRACE_MS = (MAX_TTL_S + SKEW_S) * 1000;

export type KeyState = "active" | "verifying" | "retired";

export interface SigningKey {
  readonly kid: string;
  readonly sealed: string;
  readonly createdAt: string;
  readonly demotedAt?: string;
}

interface KeysDoc {
  readonly keys: readonly SigningKey[];
}

const LABEL = "bot-api-keys";

/** A key's state at `now`: the newest undemoted key is active; a demoted one verifies for the grace period. */
export function stateOf(key: SigningKey, now = Date.now()): KeyState {
  if (key.demotedAt === undefined) return "active";
  return now - Date.parse(key.demotedAt) < VERIFY_GRACE_MS ? "verifying" : "retired";
}

function envKey(): Buffer | null {
  const secret = process.env.BOT_AUTH_SECRET?.trim();
  return secret ? createHash("sha256").update(`${LABEL}:${secret}`).digest() : null;
}

async function seal(secret: string): Promise<string> {
  const key = envKey();
  if (key === null) return `store:${await (await import("./seal")).sealWith(LABEL, secret)}`;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `env:${[iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".")}`;
}

/** The key's secret, or null when it cannot be opened here (sealed under another BOT_AUTH_SECRET). */
export async function openKey(key: SigningKey): Promise<Uint8Array | null> {
  try {
    if (key.sealed.startsWith("store:")) {
      const text = await (await import("./seal")).unsealWith(LABEL, key.sealed.slice(6));
      return text === null ? null : Buffer.from(text, "base64url");
    }
    const env = envKey();
    if (!key.sealed.startsWith("env:") || env === null) return null;
    const [iv, tag, body] = key.sealed.slice(4).split(".").map((part) => Buffer.from(part, "base64url"));
    if (iv === undefined || tag === undefined || body === undefined) return null;
    const decipher = createDecipheriv("aes-256-gcm", env, iv);
    decipher.setAuthTag(tag);
    return Buffer.from(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"), "base64url");
  } catch {
    return null;
  }
}

const fresh = async (now: number): Promise<SigningKey> => ({ kid: newId("key"), sealed: await seal(randomBytes(32).toString("base64url")), createdAt: new Date(now).toISOString() });

/** The keys, making the first active one on first use (two instances agree: the write is guarded). */
export async function signingKeys(now = Date.now()): Promise<readonly SigningKey[]> {
  const current = (await readDoc<KeysDoc>(KEYS_DOC))?.value.keys ?? [];
  if (current.some((key) => stateOf(key, now) === "active")) return current;
  const candidate = await fresh(now);
  await updateDoc<KeysDoc>(KEYS_DOC, (doc) => (doc?.keys.some((key) => stateOf(key, now) === "active") ? null : { keys: [...(doc?.keys ?? []), candidate] }));
  return (await readDoc<KeysDoc>(KEYS_DOC))?.value.keys ?? [];
}

/** A new active key; the old one verifies for the grace period. Retired keys are dropped. */
export async function rotateSigningKeys(now = Date.now()): Promise<{ readonly active: string; readonly verifying: readonly string[] }> {
  const next = await fresh(now);
  const at = new Date(now).toISOString();
  const doc = await updateDoc<KeysDoc>(KEYS_DOC, (current) => ({
    keys: [...(current?.keys ?? []).filter((key) => stateOf(key, now) !== "retired").map((key) => (key.demotedAt === undefined ? { ...key, demotedAt: at } : key)), next],
  }));
  return { active: next.kid, verifying: (doc?.keys ?? []).filter((key) => stateOf(key, now) === "verifying").map((key) => key.kid) };
}
