import { promptBucket, REVERSIBLE_MARK, UNKNOWN_MARK } from "../mac/buckets";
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
 * A Mac action that cannot be undone (docs/mac.md, bucket 3) is always asked,
 * and the charm says so; the word approve or a tap on Approve does it, a no or Deny does not.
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
/**
 * A Mac action as the charm shows and says it: what runs and where, not the whole command. The
 * screen fits a few short lines; "osascript -e tell application…" read out helps no one.
 */
export function briefly(label: string): { screen: string; spoken: string } {
  const run = /^On the Mac, in ([^:]+): (\S+)(.*)$/.exec(label);
  if (run !== null) {
    // The program, and its subcommand when it has one (git commit, npm test), then the rest if it fits.
    const [sub, ...rest] = run[3]!.trim().split(/\s+/).filter(Boolean);
    const head = `${run[2]!.split("/").pop()!}${sub !== undefined && /^[a-z][\w-]*$/.test(sub) ? ` ${sub}` : ""}`;
    const tail = (sub !== undefined && head.endsWith(` ${sub}`) ? rest : [sub, ...rest].filter(Boolean)).join(" ");
    return { screen: short(`${head} in ${run[1]}${tail ? `: ${tail}` : ""}`, 52), spoken: `Run ${head} in ${run[1]}` };
  }
  const plain = label.replace(/^On the Mac,?\s*/i, "");
  return { screen: short(plain, 52), spoken: short(plain, 80) };
}
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** The approval options, when an ask is one the charm can answer: approve and deny. */
const approveDeny = (ask: CharmAsk) => {
  const approve = ask.options.find((option) => /approve|allow/i.test(`${option.id} ${option.label}`));
  const deny = ask.options.find((option) => /deny|reject/i.test(`${option.id} ${option.label}`));
  return ask.type === "approval" && approve !== undefined && deny !== undefined ? { approve, deny } : null;
};

/** The alert that shows an approval on the charm, with its Approve and Deny buttons. */
export const APPROVE_STATUS = "Approve?";
/** For a destructive Mac action, what it does, as the card names it; null for any other ask. */
export function spokenPhrase(ask: CharmAsk): string | null {
  if (ask.type !== "approval") return null;
  const { bucket, phrase } = promptBucket(ask.title ?? ask.prompt);
  return bucket === 3 ? (phrase ?? "do it") : null;
}

export function planAsk(ask: CharmAsk): AskPlan {
  const card = ask.title ?? ask.prompt;
  if (approveDeny(ask) !== null && card.startsWith(UNKNOWN_MARK)) {
    const { screen, spoken } = briefly(card.slice(UNKNOWN_MARK.length).trim().replace(/\.\s*Once you approve[\s\S]*$/, ""));
    return {
      line: `${spoken}. Eve does not know this command; once you approve it, it runs again without asking. Say approve or deny, or tap.`,
      byVoice: true,
      alert: { type: "alert", status: APPROVE_STATUS, message: `Not known to eve\n${screen}`, emotion: "thinking" },
    };
  }
  // A Bot handing its browser over (request_takeover): only doing the step answers it, never a spoken yes.
  const takeover = /take over:\s*([\s\S]+?)\??$/i.exec(card);
  if (takeover !== null) {
    const reason = takeover[1]!.trim().replace(/[.?!\s]+$/, "");
    return {
      line: `Your turn. ${sentence(reason)} Open the Bot's computer in the console, do it there, and hand it back; it carries on from there.`,
      byVoice: false,
      alert: { type: "alert", status: "Your turn", message: short(reason), emotion: "thinking" },
    };
  }
  const phrase = spokenPhrase(ask);
  if (approveDeny(ask) !== null && phrase !== null) {
    // It always asks, and says it cannot be undone; the word approve or a tap on Approve does it (matchAnswer).
    const { label, why } = reasoned((ask.title ?? ask.prompt).replace(/^Destructive, cannot be undone:\s*/i, "").replace(/\.\s*(Approve\?|Only a spoken[\s\S]*)$/, ""));
    const { screen, spoken } = briefly(label);
    return {
      line: `${spoken}.${why ? ` ${sentence(why)}` : ""} This cannot be undone. Say approve or deny, or tap.`,
      byVoice: true,
      alert: { type: "alert", status: APPROVE_STATUS, message: `Cannot be undone\n${screen}${why ? `\n${short(why, 60)}` : ""}`, emotion: "thinking" },
    };
  }
  if (approveDeny(ask) !== null) {
    const reversible = (ask.title ?? ask.prompt).startsWith(REVERSIBLE_MARK);
    const { label, why } = reasoned((ask.title ?? ask.prompt).replace(REVERSIBLE_MARK, "").trim().replace(/^Approve\s+/i, "").replace(/\?$/, ""));
    const { screen, spoken } = briefly(label);
    return {
      line: `${spoken}.${why ? ` ${sentence(why)}` : ""}${reversible ? " It can be undone." : ""} Say approve or deny, or tap.`,
      byVoice: true,
      alert: { type: "alert", status: APPROVE_STATUS, message: `${reversible ? "Can be undone\n" : ""}${screen}${why ? `\n${short(why, 60)}` : ""}`, emotion: "thinking" },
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

/** Which option the words pick, "cancel" to leave a question unanswered, or null when it is not clear. */
export function matchAnswer(words: string, ask: CharmAsk): { readonly optionId: string } | "cancel" | null {
  const said = words.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
  if (said === "") return null;
  const pair = approveDeny(ask);
  if (pair !== null) {
    // "Never mind" to an approval denies it: left waiting, it would hold up the room and come back on every hello.
    if (CANCEL.test(said)) return { optionId: pair.deny.id };
    // A yes and a no together is not clear; nor is anything else. What cannot be undone takes the word
    // approve itself: an "okay" said in passing, to a card the person may not have noticed, is not a decision.
    const unsafe = promptBucket(ask.title ?? ask.prompt).bucket === 3;
    const yes = (unsafe ? /\bapprove[ds]?\b/ : /\b(approve[ds]?|yes|yeah|yep|ok|okay|sure|go ahead|do it|allow)\b/).test(said);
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
