/**
 * What a transcription model is told this workspace's people say (Whisper
 * reads it as what came before): eve's own words ("Mac", not "map";
 * "approve", not "a proof"), and the names only this workspace has, its Bots,
 * its Macs and the folders Bots worked in there, read from the store, so no
 * one's names are written into eve.
 */
export const EVE_WORDS = "Ask HQ to do it on my Mac. Approve. Deny. Yes, go ahead.";

/** Whisper reads about 224 tokens of prompt; this keeps well under. */
const MOST_CHARS = 600;

export function vocabulary(names: { readonly bots?: readonly string[]; readonly macs?: readonly string[]; readonly places?: readonly string[] }): string {
  const list = (items: readonly string[] | undefined) => [...new Set((items ?? []).map((item) => item.trim()).filter(Boolean))].join(", ");
  const parts = [
    EVE_WORDS,
    names.bots?.length ? `Bots: ${list(names.bots)}.` : "",
    names.macs?.length ? `Macs: ${list(names.macs)}.` : "",
    names.places?.length ? `Folders: ${list(names.places)}.` : "",
  ].filter(Boolean);
  return parts.join(" ").slice(0, MOST_CHARS);
}

/** This workspace's vocabulary, from the store; eve's own words alone if it cannot be read. */
export async function vocabularyFor(workspaceId: string): Promise<string> {
  try {
    const [{ listBots }, { pairedMacs }, { recentPlaces }] = await Promise.all([import("../bots"), import("../mac/hands"), import("../mac/places")]);
    const [bots, macs, places] = await Promise.all([listBots(workspaceId), pairedMacs(workspaceId), recentPlaces(workspaceId)]);
    return vocabulary({ bots: bots.map((bot) => bot.name), macs: macs.map((mac) => mac.name), places });
  } catch {
    return EVE_WORDS;
  }
}
