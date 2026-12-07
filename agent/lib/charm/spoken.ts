/**
 * The model writes markdown; the charm speaks (docs/plan/charm.md, C1.3).
 * `SentenceStream` takes the reply as it streams and hands back whole
 * sentences, ready to speak, as soon as each one ends, so the first is
 * spoken while the model is still writing the rest.
 */

/** Words that end in a full stop without ending the sentence. */
const ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "e.g", "i.e", "approx", "no", "inc", "ltd", "co", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "u.s", "a.m", "p.m"]);

/** Markdown made speakable: no code, links read as their text, no markup. */
export function toSpoken(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<?https?:\/\/[^\s>)]+>?/g, "a link")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, "")
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) => `${row.split("|").map((cell) => cell.trim()).filter(Boolean).join(", ")}.`)
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    // The charm's font has no dashes, and a comma is how a dash is said.
    .replace(/\s*[\u2014\u2013]\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Where the sentence in `text` ends (just past its punctuation), or -1 while it may go on. */
function sentenceEnd(text: string): number {
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    // A blank line ends a paragraph or list: the break itself is consumed.
    if (char === "\n" && text[i + 1] === "\n") return i + 2;
    // So does a line that starts a list item: each item is said on its own.
    if (char === "\n" && /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/.test(text.slice(i + 1))) return i + 1;
    if (char !== "." && char !== "!" && char !== "?") continue;
    let end = i + 1;
    while (end < text.length && /[.!?"')\]]/.test(text[end]!)) end += 1;
    // Not over until we see what follows: "3.5", "example.com" and "e.g." go on.
    if (end >= text.length) return -1;
    // Two messages run together ("…clock order.Which folder…"): a word, the stop, then a capitalised word ends it.
    const joined = /[a-z]/.test(text[i - 1] ?? "") && /^[A-Z][a-z]/.test(text.slice(end, end + 2));
    if (!/\s/.test(text[end]!) && !joined) {
      i = end - 1;
      continue;
    }
    if (char === ".") {
      const word = /([A-Za-z.]+)\.$/.exec(text.slice(0, i + 1))?.[1]?.toLowerCase() ?? "";
      if (ABBREVIATIONS.has(word) || /^[a-z]$/i.test(word)) continue;
    }
    return end;
  }
  return -1;
}

export class SentenceStream {
  private buffer = "";
  private inCode = false;

  /** Adds streamed text; returns the sentences it completed, spoken form, empty ones dropped. */
  push(delta: string): string[] {
    this.buffer += delta;
    const out: string[] = [];
    for (;;) {
      const fence = this.buffer.indexOf("```");
      if (this.inCode) {
        if (fence === -1) return out;
        this.buffer = this.buffer.slice(fence + 3).replace(/^[^\n]*\n?/, "");
        this.inCode = false;
        continue;
      }
      const end = sentenceEnd(this.buffer);
      if (fence !== -1 && (end === -1 || fence < end)) {
        this.emit(this.buffer.slice(0, fence), out);
        this.buffer = this.buffer.slice(fence + 3);
        this.inCode = true;
        continue;
      }
      if (end === -1) return out;
      this.emit(this.buffer.slice(0, end), out);
      this.buffer = this.buffer.slice(end);
    }
  }

  /** The end of the reply: whatever is left, if it says anything. */
  flush(): string[] {
    const out: string[] = [];
    if (!this.inCode) this.emit(this.buffer, out);
    this.buffer = "";
    this.inCode = false;
    return out;
  }

  private emit(raw: string, out: string[]): void {
    const spoken = toSpoken(raw);
    if (/[\p{L}\p{N}]/u.test(spoken)) out.push(spoken);
  }
}
