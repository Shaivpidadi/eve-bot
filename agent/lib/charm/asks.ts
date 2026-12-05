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
 */
export interface AskPlan {
  /** What the charm says. */
  readonly line: string;
  /** Whether the next press answers it. */
  readonly byVoice: boolean;
  readonly alert?: ServerMessage;
}

const or = (labels: readonly string[]) => (labels.length <= 1 ? (labels[0] ?? "") : `${labels.slice(0, -1).join(", ")} or ${labels.at(-1)}`);
const short = (text: string) => (text.length > 120 ? `${text.slice(0, 117).replace(/\s+\S*$/, "")}…` : text);

/** The approval options, when an ask is one the charm can answer: approve and deny. */
const approveDeny = (ask: CharmAsk) => {
  const approve = ask.options.find((option) => /approve|allow/i.test(`${option.id} ${option.label}`));
  const deny = ask.options.find((option) => /deny|reject/i.test(`${option.id} ${option.label}`));
  return ask.type === "approval" && approve !== undefined && deny !== undefined ? { approve, deny } : null;
};

/** The alert that shows an approval on the charm, with its Approve and Deny buttons. */
export const APPROVE_STATUS = "Approve?";

export function planAsk(ask: CharmAsk): AskPlan {
  if (approveDeny(ask) !== null) {
    const what = short((ask.title ?? ask.prompt).replace(/^Approve\s+/i, "").replace(/\?$/, ""));
    return { line: `${what}. Say approve or deny, or tap.`, byVoice: true, alert: { type: "alert", status: APPROVE_STATUS, message: what, emotion: "thinking" } };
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
