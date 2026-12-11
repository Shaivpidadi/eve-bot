import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { newId } from "./ids";
import { createDoc, listDocs, readDoc, updateDoc } from "./store";

/**
 * API clients: programs that call the console API (`docs/http.md`) with a
 * short-lived token instead of a console password (plan, track T).
 *
 * The owner makes a client for one workspace and gets its secret once. The
 * client trades its id and secret for a token that expires in minutes
 * (`./service-tokens`). Only a hash of the secret is kept, under the workspace
 * (`auth/clients/<workspace>/<id>.json`), so a one-workspace export carries
 * its clients and `secrets: false` leaves them out (`store/transfer.ts`).
 */

/** What a token may be used for; each console route names the one it needs. */
export const SCOPES = ["rooms:read", "rooms:write", "jobs:write", "team:read", "team:write", "connectors:write", "hands:mac", "charms:write"] as const;
export type Scope = (typeof SCOPES)[number];

export interface ClientRecord {
  /** `<workspace>.<random>`: a workspace id never holds a dot, so the id says where the record lives. */
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly scopes: readonly Scope[];
  /** sha256 of the secret, hex. */
  readonly secretHash: string;
  readonly createdAt: string;
  readonly createdBy: string;
  readonly disabled: boolean;
}

/** A client as the console shows it: never the hash. */
export type PublicClient = Omit<ClientRecord, "secretHash">;

const key = (workspaceId: string, id: string) => `auth/clients/${workspaceId}/${id}.json`;
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const publicClient = ({ secretHash: _, ...rest }: ClientRecord): PublicClient => rest;

export const isScope = (value: unknown): value is Scope => typeof value === "string" && (SCOPES as readonly string[]).includes(value);

/** The workspace a client id belongs to, or null for an id of the wrong shape. */
export function clientWorkspace(id: string): string | null {
  const cut = id.lastIndexOf(".");
  if (cut <= 0) return null;
  const workspaceId = id.slice(0, cut);
  return /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(workspaceId) && /^cli_[a-z0-9]+$/.test(id.slice(cut + 1)) ? workspaceId : null;
}

/** Makes a client; the secret is in the answer and nowhere else. */
export async function createClient(input: { workspaceId: string; name: string; scopes: readonly Scope[]; by: string }): Promise<{ client: PublicClient; secret: string }> {
  const name = input.name.trim().slice(0, 80);
  if (name === "") throw new Error("A client needs a name.");
  const scopes = [...new Set(input.scopes)].filter(isScope);
  if (scopes.length === 0) throw new Error("A client needs at least one scope.");
  const secret = `bsk_${randomBytes(32).toString("base64url")}`;
  const record: ClientRecord = {
    id: `${input.workspaceId}.${newId("cli")}`,
    workspaceId: input.workspaceId,
    name,
    scopes,
    secretHash: hash(secret),
    createdAt: new Date().toISOString(),
    createdBy: input.by,
    disabled: false,
  };
  await createDoc(key(input.workspaceId, record.id), record);
  return { client: publicClient(record), secret };
}

export async function listClients(workspaceId: string): Promise<PublicClient[]> {
  const records = await listDocs<ClientRecord>(`auth/clients/${workspaceId}/`);
  return records.map(publicClient).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Turns a client off for good: its next token request, and any token it holds (checked per request), are refused. */
export async function disableClient(workspaceId: string, id: string): Promise<PublicClient | null> {
  const next = await updateDoc<ClientRecord>(key(workspaceId, id), (current) => (current === null ? null : { ...current, disabled: true }));
  return next === null ? null : publicClient(next);
}

/** The client record when it exists; for checks on each request. */
export async function readClient(id: string): Promise<ClientRecord | null> {
  const workspaceId = clientWorkspace(id);
  return workspaceId === null ? null : ((await readDoc<ClientRecord>(key(workspaceId, id)))?.value ?? null);
}

/** The enabled client this id and secret prove, or null; the secret is compared in constant time. */
export async function verifyClient(id: string, secret: string): Promise<ClientRecord | null> {
  const record = await readClient(id);
  if (record === null || record.disabled) return null;
  const presented = Buffer.from(hash(secret), "hex");
  const stored = Buffer.from(record.secretHash, "hex");
  return presented.length === stored.length && timingSafeEqual(presented, stored) ? record : null;
}
