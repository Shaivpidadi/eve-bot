import { confirmsAction, phraseFromText, promptBucket, REVERSIBLE_MARK } from "../mac/buckets";
import type { ServerMessage } from "./frames";
import type { CharmAsk } from "./types";

/**
 * What the charm does with something a turn waits on (docs/plan/charm.md,
 * C5.2). A question with options is answered by voice, matched to one
 * option by the session, never by the model. An approval (a change on the
 * owner's Mac, an email) is answered on the charm too, by the owner's
 * decision (docs/mac.md): by voice, or by tapping Approve or Deny on its
 * screen, which the "Approve?" alert brings up. Anyone near the charm can
 * do that, as anyone holding it can. A budget or anything without options
 * stays in the console.
 *
 * A Mac action that cannot be undone (docs/mac.md, bucket 3) is different: no
 * buttons, and no tap or bare yes answers it. Only spoken words with a yes
 * and the action named ("yes, delete todo") approve it; "no" or "deny" still
 * denies. The hub checks the same words again before it lets the yes count.
 */
export interface AskPlan {
  /** What the charm says. */
  readonly line: string;
  /** Whether the next press answers it. */
  readonly byVoice: boolean;
  readonly alert?: ServerMessage;
}

const or = (labels: readonly string[]) => (labels.length <= 1 ? (labels[0] ?? "") : `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}`);
const short = (text: string, max = 120) => (text.length > max ? `${text.slice(0, max - 3).replace(/\s+\S*$/, "")}…` : text);
/** A Mac card's action and, in brackets after it, why it is in its bucket (agent/lib/mac/buckets, `approvalPrompt`). */
const reasoned = (what: string): { label: string; why: string | null } => {
  const found = /^([\s\S]*?) \(([^()]+)\)$/.exec(what);
  return found ? { label: short(found[1]!, 100), why: short(found[2]!, 100) } : { label: short(what), why: null };
};
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** The approval options, when an ask is one the charm can answer: approve and deny. */
const approveDeny = (ask: CharmAsk) => {
  const approve = ask.options.find((option) => /approve|allow/i.test(`${option.id} ${option.label}`));
  const deny = ask.options.find((option) => /deny|reject/i.test(`${option.id} ${option.label}`));
  return ask.type === "approval" && approve !== undefined && deny !== undefined ? { approve, deny } : null;
};

/** The alert that shows an approval on the charm, with its Approve and Deny buttons. */
export const APPROVE_STATUS = "Approve?";
/** The alert for an action that cannot be undone: no buttons, since a tap cannot approve it. */
export const SAY_STATUS = "Say it to approve";

/** For a destructive Mac action, the words that approve it; null for any other ask. */
export function spokenPhrase(ask: CharmAsk): string | null {
  if (ask.type !== "approval") return null;
  const { bucket, phrase } = promptBucket(ask.title ?? ask.prompt);
  return bucket === 3 ? (phrase ?? "do it") : null;
}

export function planAsk(ask: CharmAsk): AskPlan {
  const phrase = spokenPhrase(ask);
  if (approveDeny(ask) !== null && phrase !== null) {
    const { label, why } = reasoned((ask.title ?? ask.prompt).replace(/^Destructive, cannot be undone:\s*/i, "").replace(/\.\s*Only a spoken[\s\S]*$/, ""));
    return {
      line: `${label}.${why ? ` ${sentence(why)}` : ""} This cannot be undone. To do it, say: yes, ${phrase}. Or say deny.`,
      byVoice: true,
      alert: { type: "alert", status: SAY_STATUS, message: `Cannot be undone: ${label}${why ? `, ${why}` : ""}. Say "yes, ${phrase}"`, emotion: "thinking" },
    };
  }
  if (approveDeny(ask) !== null) {
    const reversible = (ask.title ?? ask.prompt).startsWith(REVERSIBLE_MARK);
    const { label, why } = reasoned((ask.title ?? ask.prompt).replace(REVERSIBLE_MARK, "").trim().replace(/^Approve\s+/i, "").replace(/\?$/, ""));
    return {
      line: `${label}.${why ? ` ${sentence(why)}` : ""}${reversible ? " It can be undone." : ""} Say approve or deny, or tap.`,
      byVoice: true,
      alert: { type: "alert", status: APPROVE_STATUS, message: `${reversible ? "Reversible: " : ""}${label}${why ? `, ${why}` : ""}`, emotion: "thinking" },
    };
  }
  if (ask.type === "question" && ask.options.length > 0 && ask.options.length <= 4) {
    return { line: `${ask.prompt} Say ${or(ask.options.map((option) => option.label))}.`, byVoice: true };
  }
  const what = short(ask.title ?? ask.prompt);
  return {
    line: `That needs your OK in the console or on Telegram: ${what}`,
    byVoice: false,
    alert: { type: "alert", status: "Waiting for you", message: what, emotion: "thinking" },
  };
}

const ORDINALS = [/\b(first|one|1st|1)\b/, /\b(second|two|2nd|2)\b/, /\b(third|three|3rd|3)\b/, /\b(fourth|four|4th|4)\b/];
const CANCEL = /\b(never ?mind|cancel|forget it|leave it|stop)\b/;

/** Which option the words pick, "cancel" to leave it unanswered, or null when it is not clear. */
export function matchAnswer(words: string, ask: CharmAsk): { readonly optionId: string } | "cancel" | null {
  const said = words.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  if (said === "") return null;
  const pair = approveDeny(ask);
  if (pair !== null && spokenPhrase(ask) !== null) {
    // Cannot be undone: a no denies; only a yes that names the action approves; anything else asks again.
    const no = /\b(deny|denied|no|nope|don t|dont|reject|cancel)\b/.test(said);
    if (no) return { optionId: pair.deny.id };
    return confirmsAction(said, phraseFromText(spokenPhrase(ask)!)) ? { optionId: pair.approve.id } : null;
  }
  if (pair !== null) {
    // A yes and a no together is not clear; nor is anything else.
    const yes = /\b(approve[ds]?|yes|yeah|yep|ok|okay|sure|go ahead|do it|allow)\b/.test(said);
    const no = /\b(deny|denied|no|nope|don t|dont|reject|stop|cancel)\b/.test(said);
    if (yes === no) return null;
    return { optionId: yes ? pair.approve.id : pair.deny.id };
  }
  if (CANCEL.test(said)) return "cancel";
  const byLabel = ask.options.filter((option) => {
    const label = option.label.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").trim();
    return label !== "" && new RegExp(`\\b${label.replace(/\s+/g, "\\s+")}\\b`).test(said);
  });
  if (byLabel.length === 1) return { optionId: byLabel[0]!.id };
  if (byLabel.length > 1) return null;
  const byOrder = ask.options.filter((_, index) => ORDINALS[index]?.test(said));
  return byOrder.length === 1 ? { optionId: byOrder[0]!.id } : null;
}

const BARE = /^(?:(?:yes|yeah|yep|ok|okay|sure|approve[ds]?|go ahead|do it|allow|deny|denied|no|nope|reject(?:ed)?|please|it|is|i)\s*)+$/;

/** Words that only answer an approval ("yes, approved", "no"): never a request of their own, whatever waits or does not. */
export function isBareAnswer(words: string): boolean {
  const said = words.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  return said !== "" && BARE.test(said);
}
