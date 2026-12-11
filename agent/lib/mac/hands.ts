import { createHash } from "node:crypto";

import { readDoc, updateDoc, writeDoc, listDocs } from "../store";
import { parseAllowlist, type Allowlist } from "./allowlist";
import { applyCall, queueCall, readCall, type MacCall } from "./calls";
import { notePlace } from "./places";

/**
 * A paired Mac from the hub's side (plan M1.2, M3.2.b; decision 0004). The
 * companion signs in as an API client with the `hands:mac` scope, so the
 * client id is the Mac's id and disabling the client disconnects it. It says
 * hello with its allowlist, polls for calls (each poll held open until there
 * is one, see pollWait), and posts each result.
 *
 * Calls wait in a small index per Mac, so a poll reads one document and
 * never lists the store.
 */
export interface MacComputer {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly version: string;
  readonly allowlist: Allowlist;
  /** sha256 of the ruleset, so a change since the last hello shows. */
  readonly allowlistHash: string;
  readonly helloAt: string;
  readonly seenAt: string;
  /**
   * Set when the companion refuses everything because its allowlist file is
   * missing or not safely owned by root (docs/mac.md): why, in its words. The
   * hub then refuses every mac_* call with it, before anyone is asked.
   */
  readonly blocked?: string | null;
}

/** A Mac that polled this recently is online. */
export const ONLINE_MS = 20_000;

/** The longest a poll is held open waiting for work: under ONLINE_MS, so a waiting Mac never looks offline. */
export const POLL_WAIT_MS = 15_000;

/**
 * Wake-ups within this process: a call queued (or answered) here reaches a
 * poll (or a waiter) held open here at once. Across serverless instances the
 * store is read again each second instead, so nothing depends on these.
 */
const wakers = new Map<string, Set<() => void>>();
function wake(key: string): void {
  for (const waker of wakers.get(key) ?? []) waker();
}
function nap(key: string, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const set = wakers.get(key) ?? new Set();
    wakers.set(key, set);
    const done = () => {
      clearTimeout(timer);
      set.delete(done);
      if (set.size === 0) wakers.delete(key);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    set.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}
const macKey = (workspaceId: string, id: string) => `mac:${workspaceId}/${id}`;
const callKey = (workspaceId: string, id: string) => `call:${workspaceId}/${id}`;

const computerKey = (workspaceId: string, id: string) => `mac/computers/${workspaceId}/${id}.json`;
const pendingKey = (workspaceId: string, id: string) => `mac/pending/${workspaceId}/${id}.json`;

export const isOnline = (mac: MacComputer, now = Date.now()) => now - Date.parse(mac.seenAt) < ONLINE_MS;

/** Records a companion's hello; null when its allowlist is not one. */
export async function hello(workspaceId: string, id: string, body: { name?: unknown; version?: unknown; allowlist?: unknown; blocked?: unknown }, now = Date.now()): Promise<MacComputer | null> {
  const allowlist = parseAllowlist(body.allowlist);
  if (allowlist === null) return null;
  const at = new Date(now).toISOString();
  const mac: MacComputer = {
    id,
    workspaceId,
    name: typeof body.name === "string" && body.name.trim() !== "" ? body.name.trim().slice(0, 80) : "Mac",
    version: typeof body.version === "string" ? body.version.slice(0, 40) : "",
    allowlist,
    allowlistHash: createHash("sha256").update(JSON.stringify(allowlist)).digest("hex"),
    helloAt: at,
    seenAt: at,
    blocked: typeof body.blocked === "string" && body.blocked.trim() !== "" ? body.blocked.trim().slice(0, 600) : null,
  };
  await writeDoc(computerKey(workspaceId, id), mac);
  return mac;
}

export async function readMac(workspaceId: string, id: string): Promise<MacComputer | null> {
  return (await readDoc<MacComputer>(computerKey(workspaceId, id)))?.value ?? null;
}

/** The workspace's paired Macs, most recently seen first. */
export async function pairedMacs(workspaceId: string): Promise<MacComputer[]> {
  return (await listDocs<MacComputer>(`mac/computers/${workspaceId}/`)).sort((a, b) => b.seenAt.localeCompare(a.seenAt));
}

/**
 * What a hub on Vercel tells a Mac as it pairs (docs/mac.md): an always-on companion asks the hub every
 * few seconds, which a Hobby plan cannot carry. Vercel does not say which plan a deployment is on.
 */
export const macNotice = (env: Readonly<Record<string, string | undefined>> = process.env): string | null =>
  env.VERCEL === "1"
    ? "This hub runs on Vercel. On the Hobby plan an always-on Mac uses up the month's Blob and function allowance within hours, and Vercel then pauses the deployment. Use the Mac companion with a local hub, or on Vercel Pro."
    : null;

/** The Mac a Bot uses: the most recently seen one that is online. */
export async function onlineMac(workspaceId: string, now = Date.now()): Promise<MacComputer | null> {
  return (await pairedMacs(workspaceId)).find((mac) => isOnline(mac, now)) ?? null;
}

/**
 * A poll: marks the Mac seen, and claims what waits for it (at most `max`).
 * An expired call is marked so and never handed out.
 */
export async function poll(workspaceId: string, id: string, max = 4, now = Date.now(), seen = true): Promise<MacCall[]> {
  if (seen) await updateDoc<MacComputer>(computerKey(workspaceId, id), (mac) => (mac === null ? null : { ...mac, seenAt: new Date(now).toISOString() }));
  const ids = (await readDoc<{ ids: string[] }>(pendingKey(workspaceId, id)))?.value.ids ?? [];
  const claimed: MacCall[] = [];
  const gone: string[] = [];
  for (const callId of ids) {
    if (claimed.length >= max) break;
    const call = await applyCall(workspaceId, callId, { type: "claim" }, now);
    gone.push(callId);
    // A late call comes back expired from the claim itself; one claimed or settled elsewhere is left alone.
    if (call?.state === "claimed") claimed.push(call);
  }
  if (gone.length > 0) await updateDoc<{ ids: string[] }>(pendingKey(workspaceId, id), (current) => ({ ids: (current?.ids ?? []).filter((x) => !gone.includes(x)) }));
  return claimed;
}

/**
 * A poll held open until there is work or `waitMs` passes (capped at
 * POLL_WAIT_MS): a call queued for this Mac goes out at once instead of at
 * the next poll, seconds later. The Mac is marked seen once, at the start.
 */
export async function pollWait(workspaceId: string, id: string, waitMs: number, signal?: AbortSignal): Promise<MacCall[]> {
  const until = Date.now() + Math.min(Math.max(0, waitMs), POLL_WAIT_MS);
  let calls = await poll(workspaceId, id);
  while (calls.length === 0 && !signal?.aborted && Date.now() < until) {
    await nap(macKey(workspaceId, id), Math.min(1_000, until - Date.now()), signal);
    if (signal?.aborted) break;
    calls = await poll(workspaceId, id, 4, Date.now(), false);
  }
  return calls;
}

/** A companion's answer to a call it claimed; null when the call is not its own or no longer waits. */
export async function postResult(workspaceId: string, id: string, callId: string, body: { ok?: unknown; result?: unknown; error?: unknown }, now = Date.now()): Promise<MacCall | null> {
  const call = await readCall(workspaceId, callId);
  if (call === null || call.computerId !== id) return null;
  const event = body.ok === true ? { type: "finish" as const, result: body.result ?? null } : { type: "fail" as const, error: typeof body.error === "string" ? body.error.slice(0, 4_000) : "The Mac could not do it." };
  const applied = await applyCall(workspaceId, callId, event, now);
  wake(callKey(workspaceId, callId));
  return applied;
}

export type MacAnswer = { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string };

/** Sends one call to a Mac and waits for its answer, reading back with backoff (plan M1.3). */
export async function callMac(input: { workspaceId: string; mac: MacComputer; tool: string; args: unknown; change: boolean; actionId?: string | null; timeoutMs?: number; signal?: AbortSignal }): Promise<MacAnswer> {
  const timeoutMs = input.timeoutMs ?? 90_000;
  const call = await queueCall({ workspaceId: input.workspaceId, computerId: input.mac.id, tool: input.tool, args: input.args, change: input.change, actionId: input.actionId ?? null, timeoutMs });
  await notePlace(input.workspaceId, input.tool, input.args);
  await updateDoc<{ ids: string[] }>(pendingKey(input.workspaceId, input.mac.id), (current) => ({ ids: [...(current?.ids ?? []), call.id] }));
  wake(macKey(input.workspaceId, input.mac.id));
  // An answer posted in this process wakes this at once; otherwise the store is read again, backing off to 1 s.
  let wait = 150;
  while (!input.signal?.aborted) {
    await nap(callKey(input.workspaceId, call.id), wait, input.signal);
    wait = Math.min(wait * 1.5, 1_000);
    const now = await readCall(input.workspaceId, call.id);
    if (now?.state === "done") return { ok: true, result: now.result };
    if (now?.state === "failed") return { ok: false, error: now.error ?? "The Mac could not do it." };
    if (now === null || now.state === "expired" || Date.now() > Date.parse(call.deadline)) {
      await applyCall(input.workspaceId, call.id, { type: "expire" });
      return { ok: false, error: "The Mac did not answer in time: it may be asleep, or its companion stopped." };
    }
  }
  return { ok: false, error: "Cancelled." };
}
