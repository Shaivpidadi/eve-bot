import { SentenceStream } from "./spoken";
import { LIMITS, type CharmHub, type CharmTimers } from "./types";

/** Said when a turn outlives `LIMITS.handOffMs`; its result arrives later through the outbox. */
export const HAND_OFF_LINE = "This is taking a while. I'll tell you when it's done.";

export type ReplyEnd = "done" | "handed-off" | "aborted";

/**
 * Follows one turn and says it a sentence at a time as it streams (plan C1.4,
 * C3.2). The first subtitle names the engine. Following stops at the
 * hand-off even while the hub is silent (a long tool run); eve finishes the
 * turn on its own.
 */
export async function followReply(input: {
  readonly hub: CharmHub;
  readonly words: string;
  readonly signal: AbortSignal;
  readonly timers: CharmTimers;
  readonly say: (sentence: string, subtitle: string) => Promise<void>;
}): Promise<ReplyEnd> {
  const stream = new SentenceStream();
  let engine: string | null = null;
  let first = true;
  const follow = new AbortController();
  const stopFollowing = () => follow.abort();
  input.signal.addEventListener("abort", stopFollowing, { once: true });
  const handOff = input.timers.setTimeout(stopFollowing, LIMITS.handOffMs);
  const sayAll = async (sentences: string[]) => {
    for (const sentence of sentences) {
      if (follow.signal.aborted) return;
      await input.say(sentence, first && engine !== null ? `${engine} · ${sentence}` : sentence);
      first = false;
    }
  };
  try {
    for await (const event of input.hub.turn(input.words, follow.signal)) {
      if (follow.signal.aborted) break;
      if (event.kind === "engine") engine = event.name;
      else if (event.kind === "text") await sayAll(stream.push(event.delta));
      else break;
    }
  } catch (error) {
    if (!follow.signal.aborted) throw error;
  } finally {
    input.timers.clearTimeout(handOff);
    input.signal.removeEventListener("abort", stopFollowing);
  }
  if (input.signal.aborted) return "aborted";
  if (follow.signal.aborted) {
    await input.say(HAND_OFF_LINE, HAND_OFF_LINE);
    return "handed-off";
  }
  await sayAll(stream.flush());
  return "done";
}
