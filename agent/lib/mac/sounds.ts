/**
 * Folder names as they sound (docs/mac.md, mac_find). Speech to text hears
 * "eve-bot" as "ive bot" or "eeve boat", names no model knows; matching by
 * sound against the folders actually on the Mac finds it without any list of
 * words. A key keeps a word's consonant sounds, folded into close groups
 * (b and p, d and t…), and an "A" where it starts with a vowel.
 */
const GROUPS: Record<string, string> = { b: "P", p: "P", d: "T", t: "T", g: "K", k: "K", c: "K", q: "K", s: "S", z: "S", x: "S", f: "F", v: "F", m: "N", n: "N", l: "L", r: "R", j: "J" };

/** One word's key: "eve" and "ive" are "AF", "bot" and "boat" are "PT". */
export function soundOf(word: string): string {
  const letters = word.toLowerCase().replace(/ph/g, "f").replace(/c(?=[eiy])/g, "s").replace(/[^a-z]/g, "");
  let key = /^[aeiouy]/.test(letters) ? "A" : "";
  for (const letter of letters) {
    const sound = GROUPS[letter];
    if (sound !== undefined && !key.endsWith(sound)) key += sound;
  }
  return key;
}

/** Words of a name or a phrase: "eve-bot", "EveBot" and "eve bot" are the same two. */
export const wordsOf = (text: string) => text.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/).filter(Boolean);

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

const near = (a: string, b: string) => (a === "" || b === "" ? 0 : 1 - distance(a, b) / Math.max(a.length, b.length));

/** How much a folder's name sounds like the words heard, 0 to 1: the best run of heard words against the whole name. */
export function soundsLike(heard: string, name: string): number {
  const said = wordsOf(heard);
  const nameWords = wordsOf(name);
  const nameKey = nameWords.map(soundOf).join("");
  const nameText = nameWords.join("").toLowerCase();
  let best = 0;
  for (let from = 0; from < said.length; from += 1) {
    for (let to = from + 1; to <= said.length && to - from <= nameWords.length + 1; to += 1) {
      const run = said.slice(from, to);
      // Mostly how it sounds, and partly how it is spelled: short keys collide ("my tax" sounds like "notes").
      const score = 0.6 * near(run.map(soundOf).join(""), nameKey) + 0.4 * near(run.join("").toLowerCase(), nameText);
      best = Math.max(best, score);
    }
  }
  return best;
}

/** The folders whose names sound most like the words heard, best first, shallower first on a tie; at most `limit`. */
export function rankFolders(heard: string, paths: readonly string[], limit = 5, floor = 0.7): { path: string; score: number }[] {
  return paths
    .map((path) => ({ path, score: Math.round(soundsLike(heard, path.split("/").filter(Boolean).at(-1) ?? "") * 100) / 100 }))
    .filter((found) => found.score >= floor)
    .sort((a, b) => b.score - a.score || a.path.split("/").length - b.path.split("/").length)
    .slice(0, limit);
}
