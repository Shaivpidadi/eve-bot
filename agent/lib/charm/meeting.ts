import { readDoc, updateDoc } from "../store";

/**
 * A meeting recorded over more than one connection (Notes mode on Vercel,
 * where a socket lasts 300 s): each connection's part is kept here, so the
 * one that ends the meeting writes up all of it. One meeting per charm; a new
 * one replaces the last.
 */
export interface MeetingPart {
  readonly n: number;
  readonly seconds: number;
  readonly transcript: string;
}

interface Stored {
  readonly id: string;
  readonly parts: readonly MeetingPart[];
  readonly at: string;
}

export const MEETING_ID = /^[a-z0-9-]{8,64}$/;
/** An hour of speech is far under this; it only stops a broken caller from filling the store. */
const MAX_TRANSCRIPT = 200_000;
const MAX_PARTS = 64;

const key = (workspaceId: string, deviceId: string) => `charm/meetings/${workspaceId}/${deviceId}.json`;

/** Keeps one part; false when it is not a part this store takes. */
export async function saveMeetingPart(workspaceId: string, deviceId: string, meeting: string, part: MeetingPart, now = Date.now()): Promise<boolean> {
  if (!MEETING_ID.test(meeting) || !Number.isInteger(part.n) || part.n < 1 || part.n > MAX_PARTS) return false;
  if (!Number.isFinite(part.seconds) || part.seconds < 0 || part.transcript.length > MAX_TRANSCRIPT) return false;
  const clean: MeetingPart = { n: part.n, seconds: Math.floor(part.seconds), transcript: part.transcript };
  await updateDoc<Stored>(key(workspaceId, deviceId), (current) => {
    const parts = current?.id === meeting ? current.parts.filter((p) => p.n !== clean.n) : [];
    return { id: meeting, parts: [...parts, clean].sort((a, b) => a.n - b.n), at: new Date(now).toISOString() };
  });
  return true;
}

/** The parts kept so far for this meeting, in order; empty for any other. */
export async function meetingParts(workspaceId: string, deviceId: string, meeting: string): Promise<readonly MeetingPart[]> {
  const stored = (await readDoc<Stored>(key(workspaceId, deviceId)))?.value;
  return stored?.id === meeting ? stored.parts : [];
}
