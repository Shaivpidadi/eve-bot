import { readDoc, writeDoc } from "../store";
import type { Classified } from "./buckets";

/**
 * What the hub remembers about one Mac approval (docs/mac.md): the bucket the
 * card was made for, and for a destructive one the words a person spoke to
 * answer it. The approval's response policy reads both, so a tap or a bare
 * yes can never approve a destructive action, whichever client sends it.
 */
const cardKey = (sessionId: string, callId: string) => `mac/cards/${sessionId}/${callId}.json`;
const spokenKey = (interactionId: string) => `mac/spoken/${interactionId}.json`;

/** Cards made in this process, for the approval's prompt, which cannot wait on the store. */
const recent = new Map<string, Classified>();

/** A card as kept: its classification, and for a command, the command line (to remember an approved unknown one). */
export type Card = Classified & { readonly command?: { readonly workspaceId: string; readonly argv: readonly string[]; readonly cwd?: string } };

export async function noteCard(sessionId: string, callId: string, classified: Classified, command?: Card["command"]): Promise<void> {
  recent.set(callId, classified);
  if (recent.size > 200) recent.delete(recent.keys().next().value!);
  await writeDoc<Card>(cardKey(sessionId, callId), command !== undefined ? { ...classified, command } : classified);
}

export const cardOf = (callId: string) => recent.get(callId) ?? null;

export async function readCard(sessionId: string, callId: string): Promise<Card | null> {
  try {
    return (await readDoc<Card>(cardKey(sessionId, callId)))?.value ?? null;
  } catch {
    return null;
  }
}

/** The words spoken to answer an approval, as the charm heard them (never set by a tap). */
export async function noteSpoken(interactionId: string, text: string): Promise<void> {
  await writeDoc(spokenKey(interactionId), { text: text.slice(0, 500), at: new Date().toISOString() });
}

export async function readSpoken(interactionId: string): Promise<string | null> {
  try {
    return (await readDoc<{ text: string }>(spokenKey(interactionId)))?.value.text ?? null;
  } catch {
    return null;
  }
}
