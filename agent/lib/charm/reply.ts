import { SentenceStream } from "./spoken";
import { LIMITS, type CharmAsk, type CharmTimers, type HubEvent } from "./types";

/** Said when a turn outlives `LIMITS.handOffMs`; its result arrives later through the outbox. */
export const HAND_OFF_LINE = "This is taking a while. I'll tell you when it's done.";

export type ReplyEnd = "done" | "handed-off" | "aborted";

export interface Reply {
  readonly end: ReplyEnd;
  /** What the turn ended up waiting on, if anything. */
  readonly ask: CharmAsk | null;
  /** Whether the turn called any tool, and what it said: a reply that acted on nothing is checked (see CharmHub.followThrough). */
  readonly acted?: boolean;
  readonly said?: string;
  /** What was said after the last tool call, when any text followed it (skips pre-tool preamble). */
  readonly final?: string;
}

/** The engine as the screen shows it: "nemotron-3.5-super-vl:free" is "Nemotron", "Claude" stays. */
export function engineLabel(name: string): string {
  const model = name.split("/").pop()!.split(":")[0]!;
  const word = /^[A-Za-z]+/.exec(model)?.[0];
  if (word === undefined) return name;
  return word.length <= 3 ? word.toUpperCase() : word[0]!.toUpperCase() + word.slice(1);
}

/**
 * A long first sentence as two, at its first comma, when both halves are a fair length:
 * a voice made on this machine takes about a second plus a little per letter, so the
 * shorter first half starts playing sooner, and the rest is made while it plays.
 */
export function firstBreath(sentence: string): string[] {
  if (sentence.length < 60) return [sentence];
  const comma = sentence.indexOf(", ", 20);
  return comma < 0 || sentence.length - comma < 20 ? [sentence] : [sentence.slice(0, comma + 1), sentence.slice(comma + 2)];
}

/**
 * Follows one turn and says it a sentence at a time as it streams (plan C1.4,
 * C3.2). The first subtitle names the engine. Following stops at the
 * hand-off even while the hub is silent (a long tool run); eve finishes the
 * turn on its own.
 */
export async function followReply(input: {
  /** The turn's events: a new turn, or one carrying on after an answer. */
  readonly events: (signal: AbortSignal) => AsyncIterable<HubEvent>;
  readonly signal: AbortSignal;
  readonly timers: CharmTimers;
  readonly say: (sentence: string, subtitle: string) => Promise<void>;
  /** A tool the turn called, by name, before any of the reply is said. */
  readonly calling?: (tool: string) => void;
}): Promise<Reply> {
  const stream = new SentenceStream();
  let engine: string | null = null;
  let first = true;
  let ask: CharmAsk | null = null;
  let acted = false;
  let said = "";
  let afterCalls = "";
  const follow = new AbortController();
  const stopFollowing = () => follow.abort();
  input.signal.addEventListener("abort", stopFollowing, { once: true });
  const handOff = input.timers.setTimeout(stopFollowing, LIMITS.handOffMs);
  const sayAll = async (sentences: string[]) => {
    for (const sentence of sentences) {
      // The reply's first sentence is said in two at its first comma: its voice is ready sooner.
      for (const part of first ? firstBreath(sentence) : [sentence]) {
        if (follow.signal.aborted) return;
        await input.say(part, first && engine !== null ? `${engine} · ${part}` : part);
        first = false;
      }
    }
  };
  try {
    for await (const event of input.events(follow.signal)) {
      if (follow.signal.aborted) break;
      if (event.kind === "engine") engine = engineLabel(event.name);
      else if (event.kind === "ask") ask = event.ask;
      else if (event.kind === "call") {
        acted = true;
        afterCalls = "";
        if (event.name !== undefined && said === "") input.calling?.(event.name);
      }
      else if (event.kind === "text") {
        said += event.delta;
        afterCalls += event.delta;
        await sayAll(stream.push(event.delta));
      }
      else break;
    }
  } catch (error) {
    if (!follow.signal.aborted) throw error;
  } finally {
    input.timers.clearTimeout(handOff);
    input.signal.removeEventListener("abort", stopFollowing);
  }
  if (input.signal.aborted) return { end: "aborted", ask: null };
  if (follow.signal.aborted) {
    await input.say(HAND_OFF_LINE, HAND_OFF_LINE);
    return { end: "handed-off", ask: null };
  }
  await sayAll(stream.flush());
  const final = afterCalls.trim();
  return { end: "done", ask, acted: acted || ask !== null, said, ...(acted && final !== "" ? { final } : {}) };
}
