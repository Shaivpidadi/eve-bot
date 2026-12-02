import type { ServerMessage } from "./frames";
import type { CharmAsk } from "./types";

/**
 * What the charm does with something a turn waits on (docs/plan/charm.md,
 * C5.2). A question with options is answered by voice, matched to one
 * option by the session, never by the model. Anything else (an approval to
 * send, post, delete, buy or change the Mac, a budget) is never answered by
 * voice: anyone near the charm can speak. It is read out and shown, and
 * answered in the console or Telegram.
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

export function planAsk(ask: CharmAsk): AskPlan {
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
