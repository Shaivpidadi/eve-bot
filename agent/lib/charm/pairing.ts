import { randomBytes, randomInt } from "node:crypto";

import { createDoc, deleteDoc, readDoc, writeDoc } from "../store";
import { addDevice, boardKey, deviceForBoard, pairedDevice, type PublicDevice } from "./devices";

/**
 * Pairing a charm with xiaozhi's own activation (docs/plan/charm.md, C2.2):
 * an unknown board is shown a six-digit code, the owner types it in Settings
 * → Devices, and the board's polling of `/activate` turns from 202 to 200.
 * Stock boards cannot prove anything at activation (C0.3), so the code the
 * owner reads off the screen is the proof.
 */
export const CODE_LIFE_MS = 10 * 60_000;

interface Pending {
  readonly deviceId: string;
  readonly clientId: string;
  readonly code: string;
  /** Random; stock firmware enters activation only when one is present. */
  readonly challenge: string;
  readonly expiresAt: number;
}

const pendingKey = (deviceId: string) => `charm/pending/${boardKey(deviceId)}.json`;
const codeKey = (code: string) => `charm/codes/${code}.json`;

/** The code this board should show, made or reused. */
export async function startPairing(deviceId: string, clientId: string, now = Date.now()): Promise<Pending> {
  const current = (await readDoc<Pending>(pendingKey(deviceId)))?.value;
  if (current !== undefined && current.clientId === clientId && current.expiresAt > now + 60_000) return current;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const taken = (await readDoc<{ expiresAt: number }>(codeKey(code)))?.value;
    if (taken !== undefined && taken.expiresAt > now) continue;
    const pending: Pending = { deviceId, clientId, code, challenge: randomBytes(16).toString("hex"), expiresAt: now + CODE_LIFE_MS };
    await writeDoc(codeKey(code), { deviceId, expiresAt: pending.expiresAt });
    await writeDoc(pendingKey(deviceId), pending);
    return pending;
  }
  throw new Error("Could not find a free pairing code; try again.");
}

/** What `/activate` answers: paired (200), still waiting for the code (202), or nothing to wait for. */
export async function activationState(deviceId: string, clientId: string, now = Date.now()): Promise<"paired" | "pending" | "unknown"> {
  if ((await deviceForBoard(deviceId, clientId)) !== null) return "paired";
  const pending = (await readDoc<Pending>(pendingKey(deviceId)))?.value;
  return pending !== undefined && pending.clientId === clientId && pending.expiresAt > now ? "pending" : "unknown";
}

/** The owner typed a code: the board it belongs to joins this workspace. */
export async function claimCode(input: { workspaceId: string; code: string; name: string; by: string; now?: number }): Promise<PublicDevice | null> {
  const now = input.now ?? Date.now();
  const code = input.code.replace(/\D/g, "");
  if (code.length !== 6) return null;
  const pointer = (await readDoc<{ deviceId: string; expiresAt: number }>(codeKey(code)))?.value;
  if (pointer === undefined || pointer.expiresAt <= now) return null;
  const pending = (await readDoc<Pending>(pendingKey(pointer.deviceId)))?.value;
  if (pending === undefined || pending.code !== code || pending.expiresAt <= now) return null;
  return redeem(pending, input, now);
}

/**
 * The Mac app set this board up over Bluetooth and read its identity there (decision 0006):
 * the board waiting with exactly that identity joins this workspace, or, set up again, the
 * device it already is comes back. "waiting" until the board has asked the hub; null when it
 * is another workspace's.
 */
export async function pairBoard(input: { workspaceId: string; deviceId: string; clientId: string; name: string; by: string; now?: number }): Promise<{ device: PublicDevice; already: boolean } | "waiting" | null> {
  const now = input.now ?? Date.now();
  const paired = await pairedDevice(input.deviceId, input.clientId);
  if (paired !== null) return paired.workspaceId === input.workspaceId ? { device: paired, already: true } : null;
  const pending = (await readDoc<Pending>(pendingKey(input.deviceId)))?.value;
  // Another Client-Id is not this board's request (or an old one): its own replaces it when it asks.
  if (pending === undefined || pending.expiresAt <= now || pending.clientId !== input.clientId) return "waiting";
  const device = await redeem(pending, input, now);
  // Null here is a claim still running (or the board's again): the next try settles it.
  return device === null ? "waiting" : { device, already: false };
}

/** How long a claim may be mid-way before another call takes it over: one that crashed between its two writes. */
const CLAIM_STALE_MS = 30_000;

/**
 * One claim per pending pairing, even when two calls arrive at once: the marker is made first.
 * A call that finds the marker from this workspace returns the device it made, or, when the
 * claim stopped half-way (its process died before the device was written), finishes it.
 */
async function redeem(pending: Pending, input: { workspaceId: string; name: string; by: string }, now: number): Promise<PublicDevice | null> {
  const marker = `charm/claimed/${pending.code}-${pending.challenge}.json`;
  try {
    await createDoc(marker, { workspaceId: input.workspaceId, at: new Date(now).toISOString() });
  } catch {
    const doc = await readDoc<{ workspaceId: string; at: string }>(marker);
    const found = doc?.value;
    if (doc === null || found === undefined || found.workspaceId !== input.workspaceId) return null;
    const done = await pairedDevice(pending.deviceId, pending.clientId);
    if (done !== null) return done.workspaceId === input.workspaceId ? done : null;
    if (now - Date.parse(found.at) < CLAIM_STALE_MS) return null;
    // Taking it over moves the marker on from the version read: of two calls at once, one wins.
    try {
      await writeDoc(marker, { workspaceId: input.workspaceId, at: new Date(now).toISOString() }, doc.version);
    } catch {
      return null;
    }
  }
  const device = await addDevice({ workspaceId: input.workspaceId, deviceId: pending.deviceId, clientId: pending.clientId, name: input.name, by: input.by });
  await deleteDoc(pendingKey(pending.deviceId));
  await deleteDoc(codeKey(pending.code));
  return device;
}
