import { posix } from "node:path";

import { readDoc, updateDoc } from "../store";

/**
 * The folders on the owner's Mac that Bots have worked in lately, by name
 * ("eve-bot", "Notes"), most recent first. Speech to text is told them, so a
 * spoken folder name is heard as the folder ("eve-bot", not "eBot"): learned
 * from use, never written into eve. Its own document, so a companion's hello
 * (which rewrites the Mac's record) keeps it.
 */
const MOST = 12;
const placesKey = (workspaceId: string) => `mac/places/${workspaceId}.json`;

/** The folder a call works in, by name: a command's cwd, or the folder of a file it writes. Null for the home folder and above. */
export function placeOf(tool: string, args: unknown): string | null {
  const value = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  const where = tool === "write" && typeof value.path === "string" ? posix.dirname(value.path) : typeof value.cwd === "string" ? value.cwd : null;
  if (where === null || !posix.isAbsolute(where)) return null;
  const parts = posix.normalize(where).split("/").filter(Boolean);
  // "/", "/Users", "/Users/<name>": a person's home is no place anyone names.
  return parts.length <= 2 ? null : parts.at(-1)!;
}

/** Notes where a call worked, best effort: a failure here never fails the call. */
export async function notePlace(workspaceId: string, tool: string, args: unknown): Promise<void> {
  const place = placeOf(tool, args);
  if (place === null) return;
  await updateDoc<{ names: string[] }>(placesKey(workspaceId), (current) => ({
    names: [place, ...(current?.names ?? []).filter((name) => name !== place)].slice(0, MOST),
  })).catch(() => undefined);
}

export async function recentPlaces(workspaceId: string): Promise<string[]> {
  return (await readDoc<{ names: string[] }>(placesKey(workspaceId)).catch(() => null))?.value?.names ?? [];
}
