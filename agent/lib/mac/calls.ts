import { newId } from "../ids";
import { createDoc, readDoc, updateDoc } from "../store";

/**
 * Calls to a paired Mac, through the store (plan M1; decision 0004): the hub
 * writes a call, the companion on the Mac polls for it, claims it, runs it,
 * and posts the result. A serverless hub cannot hold a socket to a Mac behind
 * NAT, so nothing here needs one.
 *
 * Each call is one document with one guarded transition at a time, the same
 * shape as a job claim: a call is claimed once, an expired call never runs,
 * and a result that arrives after the deadline is dropped.
 */
export type CallState = "queued" | "claimed" | "done" | "failed" | "expired";

export interface MacCall {
  readonly id: string;
  readonly workspaceId: string;
  readonly computerId: string;
  readonly tool: string;
  readonly args: unknown;
  /** Changes something on the Mac: only queued once its action is approved (M3.1). */
  readonly change: boolean;
  readonly actionId: string | null;
  readonly state: CallState;
  readonly createdAt: string;
  readonly deadline: string;
  readonly claimedAt?: string;
  readonly result?: unknown;
  readonly error?: string;
}

export type CallEvent = { readonly type: "claim" } | { readonly type: "finish"; readonly result: unknown } | { readonly type: "fail"; readonly error: string } | { readonly type: "expire" };

/** The next state of a call, or null when the event does not apply. Time decides expiry before anything else. */
export function nextCall(call: MacCall, event: CallEvent, now: number): MacCall | null {
  const at = new Date(now).toISOString();
  const late = now >= Date.parse(call.deadline);
  if (call.state !== "queued" && call.state !== "claimed") return null;
  if (late || event.type === "expire") return { ...call, state: "expired" };
  if (event.type === "claim") return call.state === "queued" ? { ...call, state: "claimed", claimedAt: at } : null;
  if (call.state !== "claimed") return null;
  return event.type === "finish" ? { ...call, state: "done", result: event.result } : { ...call, state: "failed", error: event.error };
}

const key = (workspaceId: string, id: string) => `mac/calls/${workspaceId}/${id}.json`;

/** Queues a call that must be answered within `timeoutMs`. A change needs its approved action's id. */
export async function queueCall(input: { workspaceId: string; computerId: string; tool: string; args: unknown; change: boolean; actionId?: string | null; timeoutMs: number; now?: number }): Promise<MacCall> {
  if (input.change && !input.actionId) throw new Error("A change on the Mac needs an approved action before it is queued.");
  const now = input.now ?? Date.now();
  const call: MacCall = {
    id: newId("mcall"),
    workspaceId: input.workspaceId,
    computerId: input.computerId,
    tool: input.tool,
    args: input.args,
    change: input.change,
    actionId: input.actionId ?? null,
    state: "queued",
    createdAt: new Date(now).toISOString(),
    deadline: new Date(now + input.timeoutMs).toISOString(),
  };
  await createDoc(key(input.workspaceId, call.id), call);
  return call;
}

/** Applies one event to a stored call; the call as it now stands, or null when the event did not apply. */
export async function applyCall(workspaceId: string, id: string, event: CallEvent, now = Date.now()): Promise<MacCall | null> {
  const applied: { call: MacCall | null } = { call: null };
  await updateDoc<MacCall>(key(workspaceId, id), (current) => {
    const next = current === null ? null : nextCall(current, event, now);
    applied.call = next;
    return next;
  });
  return applied.call;
}

export async function readCall(workspaceId: string, id: string): Promise<MacCall | null> {
  return (await readDoc<MacCall>(key(workspaceId, id)))?.value ?? null;
}
