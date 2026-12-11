import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { newId } from "../ids";
import { sealWith, unsealWith } from "../seal";
import { createClient, disableClient } from "../service-auth";
import { createDoc, deleteDoc, listDocs, readDoc, updateDoc, writeDoc } from "../store";

/**
 * Paired charms (docs/plan/charm.md, C2.1). Stock firmware asks for its
 * socket address and token at every boot and never sends the token back
 * there, so the hub must be able to hand it out again: the token is sealed,
 * not hashed, and given only to the same `Device-Id` and `Client-Id`
 * (docs/research/charm-spikes.md, C0.3). Records live under `auth/`, so a
 * `secrets: false` export leaves them out.
 */
export interface DeviceRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  /** The board's MAC address, as the firmware sends it. */
  readonly deviceId: string;
  /** A UUID the firmware keeps in its storage: a weak secret, sent only over TLS. */
  readonly clientId: string;
  readonly sealedToken: string;
  readonly createdAt: string;
  readonly pairedBy: string;
  readonly revoked: boolean;
  /** The API client the charm's gateway mints its short-lived tokens from (rooms:read, rooms:write). */
  readonly apiClientId: string;
  /** How far into its room the charm has heard, in the stream's cursor; replies after it are news. */
  /** The language its firmware speaks, from its boot check ("en"): speech to text is told it, not left to guess. */
  readonly language?: string;
  readonly heard?: number;
  /** The room's generation that place is in: a room started over is a new stream, read from its start. */
  readonly heardGeneration?: number;
  /** When its gateway last started a session for it: the charm's socket reached the hub (the Mac app's "ready"). */
  readonly connectedAt?: string;
  /** Its battery when it last said, as its firmware reports it (`self.get_device_status`); none without one. */
  readonly battery?: { readonly level: number; readonly charging: boolean; readonly at: string };
}

export type PublicDevice = Omit<DeviceRecord, "sealedToken" | "clientId">;

const LABEL = "charm-device";
const recordKey = (workspaceId: string, id: string) => `auth/devices/${workspaceId}/${id}.json`;
/** Which workspace a board belongs to, by a hash of its MAC (a key holds no colons). */
export const boardKey = (deviceId: string) => createHash("sha256").update(deviceId.trim().toLowerCase()).digest("hex").slice(0, 32);
const indexKey = (deviceId: string) => `charm/boards/${boardKey(deviceId)}.json`;
const publicDevice = ({ sealedToken: _token, clientId: _client, ...rest }: DeviceRecord): PublicDevice => rest;
const same = (a: string, b: string) => {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
};

/** Pairs a board to a workspace; the token goes to the board at its next check. */
export async function addDevice(input: { workspaceId: string; deviceId: string; clientId: string; name: string; by: string }): Promise<PublicDevice> {
  const id = newId("dev");
  const { client } = await createClient({ workspaceId: input.workspaceId, name: `Charm: ${input.name.trim().slice(0, 60) || "Charm"}`, scopes: ["rooms:read", "rooms:write"], by: input.by });
  const token = `bdv.${input.workspaceId}.${id}.${randomBytes(24).toString("base64url")}`;
  const record: DeviceRecord = {
    id,
    workspaceId: input.workspaceId,
    name: input.name.trim().slice(0, 60) || "Charm",
    deviceId: input.deviceId,
    clientId: input.clientId,
    sealedToken: await sealWith(LABEL, token),
    createdAt: new Date().toISOString(),
    pairedBy: input.by,
    revoked: false,
    apiClientId: client.id,
  };
  await createDoc(recordKey(input.workspaceId, id), record);
  const older = (await readDoc<{ workspaceId: string; id: string }>(indexKey(input.deviceId)))?.value;
  // A board paired again moves to its newest record, and the older is revoked: its token, wherever it went, stops.
  await writeDoc(indexKey(input.deviceId), { workspaceId: input.workspaceId, id });
  if (older !== undefined && older.id !== id) await revokeDevice(older.workspaceId, older.id);
  return publicDevice(record);
}

/** The paired, unrevoked record for this board and its token, or null: an unknown board or a mismatched Client-Id. */
export async function deviceForBoard(deviceId: string, clientId: string): Promise<{ record: DeviceRecord; token: string } | null> {
  const index = (await readDoc<{ workspaceId: string; id: string }>(indexKey(deviceId)))?.value;
  if (index === undefined) return null;
  const record = (await readDoc<DeviceRecord>(recordKey(index.workspaceId, index.id)))?.value;
  if (record === undefined || record.revoked || !same(record.deviceId.toLowerCase(), deviceId.trim().toLowerCase()) || !same(record.clientId, clientId)) return null;
  const token = await unsealWith(LABEL, record.sealedToken);
  return token === null ? null : { record, token };
}

/** The board's device as Settings shows it, when it is paired with this Client-Id. */
export async function pairedDevice(deviceId: string, clientId: string): Promise<PublicDevice | null> {
  const found = await deviceForBoard(deviceId, clientId);
  return found === null ? null : publicDevice(found.record);
}

/** The record a device token belongs to, if it is current: right token, not revoked. */
export async function verifyDeviceToken(token: string): Promise<DeviceRecord | null> {
  const [prefix, workspaceId, id] = token.split(".");
  if (prefix !== "bdv" || !workspaceId || !id || !/^[a-z0-9_-]{1,64}$/i.test(workspaceId) || !/^dev_[a-z0-9]+$/i.test(id)) return null;
  const record = (await readDoc<DeviceRecord>(recordKey(workspaceId, id)))?.value;
  if (record === undefined || record.revoked) return null;
  const stored = await unsealWith(LABEL, record.sealedToken);
  return stored !== null && same(stored, token) ? record : null;
}

export async function listDevices(workspaceId: string): Promise<PublicDevice[]> {
  return (await listDocs<DeviceRecord>(`auth/devices/${workspaceId}/`)).map(publicDevice).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function renameDevice(workspaceId: string, id: string, name: string): Promise<PublicDevice | null> {
  const next = await updateDoc<DeviceRecord>(recordKey(workspaceId, id), (current) => (current === null ? null : { ...current, name: name.trim().slice(0, 60) || current.name }));
  return next === null ? null : publicDevice(next);
}

/**
 * The charm reached the hub: its gateway starting a session (at most once a minute), or its check at
 * boot (every time: the Mac app waits for the one after set-up, and boots are few).
 */
export async function noteConnected(device: DeviceRecord, now = Date.now(), always = false): Promise<void> {
  if (!always && device.connectedAt !== undefined && now - Date.parse(device.connectedAt) < 60_000) return;
  await updateDoc<DeviceRecord>(recordKey(device.workspaceId, device.id), (current) => (current === null || current.revoked ? null : { ...current, connectedAt: new Date(now).toISOString() }));
}

/** Moves the charm's place in its room forward (never back). */
export async function noteHeard(workspaceId: string, id: string, cursor: number, generation = 0): Promise<number | null> {
  const next = await updateDoc<DeviceRecord>(recordKey(workspaceId, id), (current) => {
    if (current === null || current.revoked) return null;
    // Only forward within one generation of the room; a room started over begins again from its start.
    const same = (current.heardGeneration ?? 0) === generation;
    // Never heard (a new charm) is written even at 0, an empty room: it is how a first session is told apart.
    if (same && current.heard !== undefined && cursor <= current.heard) return null;
    return { ...current, heard: Math.floor(cursor), heardGeneration: generation };
  });
  return next?.heard ?? null;
}

/** Where the charm had heard its room to, if that was in the room as it now stands (not one since started over). */
export const heardIn = (device: DeviceRecord, generation: number): number | null => ((device.heardGeneration ?? 0) === generation ? (device.heard ?? null) : null);

/** Whether any workspace has a charm paired and not revoked: `npm start` runs the charm's socket server only then. */
export async function anyCharmPaired(): Promise<boolean> {
  for (const index of await listDocs<{ workspaceId: string; id: string }>("charm/boards/")) {
    const record = (await readDoc<DeviceRecord>(recordKey(index.workspaceId, index.id)))?.value;
    if (record !== undefined && record !== null && !record.revoked) return true;
  }
  return false;
}

/** The board's language, as its boot check reports it ("en-US"): its primary part, or nothing when it is not one. */
export function languageOf(code: unknown): string | null {
  const match = typeof code === "string" ? /^([a-z]{2,3})(?:[-_][A-Za-z0-9]{2,8})*$/.exec(code.trim()) : null;
  return match ? match[1]! : null;
}

/** Keeps a paired board's language; best effort, as the boot check must answer anyway. */
export async function noteLanguage(deviceId: string, clientId: string, code: unknown): Promise<void> {
  const language = languageOf(code);
  if (language === null) return;
  const found = await deviceForBoard(deviceId, clientId).catch(() => null);
  if (found === null || found.record.language === language) return;
  await updateDoc<DeviceRecord>(recordKey(found.record.workspaceId, found.record.id), (current) => (current === null || current.revoked ? null : { ...current, language })).catch(() => undefined);
}

/** Keeps the battery a charm reported as its socket opened. */
export async function noteBattery(device: DeviceRecord, level: number, charging: boolean, now = Date.now()): Promise<void> {
  const battery = { level: Math.max(0, Math.min(100, Math.round(level))), charging, at: new Date(now).toISOString() };
  await updateDoc<DeviceRecord>(recordKey(device.workspaceId, device.id), (current) => (current === null || current.revoked ? null : { ...current, battery }));
}

/** Revokes for good: the token stops at once, and the board is asked to pair again at its next boot. */
export async function revokeDevice(workspaceId: string, id: string): Promise<PublicDevice | null> {
  const next = await updateDoc<DeviceRecord>(recordKey(workspaceId, id), (current) => (current === null ? null : { ...current, revoked: true }));
  if (next === null) return null;
  await disableClient(workspaceId, next.apiClientId);
  const index = (await readDoc<{ workspaceId: string; id: string }>(indexKey(next.deviceId)))?.value;
  if (index?.id === id) await deleteDoc(indexKey(next.deviceId));
  return publicDevice(next);
}
