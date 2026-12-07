import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { engineLabel, firstBreath, followReply, HAND_OFF_LINE } from "../agent/lib/charm/reply";
import { LIMITS, realTimers, type CharmHub, type HubEvent } from "../agent/lib/charm/types";

/** Following a turn and saying it (plan C1.4, C3.2). */
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const replying = (events: HubEvent[]): CharmHub => ({
  async *answer() {},
  news: async () => ({ said: [], end: 0 }),
  position: () => 0,
  async *turn() {
    for (const event of events) yield event;
  },
});

const silent: CharmHub = {
  async *answer() {},
  news: async () => ({ said: [], end: 0 }),
  position: () => 0,
  // eslint-disable-next-line require-yield
  async *turn(_words, signal) {
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
  },
};

function run(hub: CharmHub, signal = new AbortController().signal) {
  const said: [string, string][] = [];
  const end = followReply({ events: (s) => hub.turn("hi", s), signal, timers: realTimers, say: async (sentence, subtitle) => void said.push([sentence, subtitle]) });
  return { said, end };
}

describe("followReply", () => {
  it("knows a turn that called a tool acted, whatever it said", async () => {
    const r = run(replying([{ kind: "text", delta: "Committing it now." }, { kind: "call" }, { kind: "done" }]));
    expect(await r.end).toMatchObject({ acted: true, said: "Committing it now." });
  });


  it("says each sentence as it completes, naming the engine on the first subtitle only", async () => {
    const r = run(replying([{ kind: "engine", name: "Claude" }, { kind: "text", delta: "Hi there. Sec" }, { kind: "text", delta: "ond one" }, { kind: "done" }]));
    // No tool was called: what it said comes back, for the follow-through check.
    expect(await r.end).toEqual({ end: "done", ask: null, acted: false, said: "Hi there. Second one" });
    expect(r.said).toEqual([
      ["Hi there.", "Claude · Hi there."],
      ["Second one", "Second one"],
    ]);
  });

  it("says the reply, then returns what the turn ended up waiting on", async () => {
    const ask = { requestId: "q", type: "question", prompt: "Which?", options: [{ id: "a", label: "A" }] };
    const r = run(replying([{ kind: "text", delta: "Let me check." }, { kind: "ask", ask }, { kind: "done" }]));
    expect(await r.end).toMatchObject({ end: "done", ask, acted: true });
    expect(r.said).toEqual([["Let me check.", "Let me check."]]);
  });

  it("hands a silent turn off at 240 s, with a line saying so", async () => {
    const r = run(silent);
    await vi.advanceTimersByTimeAsync(LIMITS.handOffMs - 1);
    expect(r.said).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await r.end).toEqual({ end: "handed-off", ask: null });
    expect(r.said).toEqual([[HAND_OFF_LINE, HAND_OFF_LINE]]);
  });

  it("ends quietly when the person aborts", async () => {
    const turn = new AbortController();
    const r = run(silent, turn.signal);
    turn.abort();
    expect(await r.end).toEqual({ end: "aborted", ask: null });
    expect(r.said).toEqual([]);
  });

  it("passes a hub failure on", async () => {
    const failing: CharmHub = {
      async *answer() {},
      news: async () => ({ said: [], end: 0 }),
      position: () => 0,
      // eslint-disable-next-line require-yield
      async *turn() {
        throw new Error("hub down");
      },
    };
    await expect(run(failing).end).rejects.toThrow("hub down");
  });
});

describe("engineLabel", () => {
  it("shows a model id as a short name", () => {
    expect(engineLabel("nvidia/nemotron-3.5-super-vl:free")).toBe("Nemotron");
    expect(engineLabel("claude-haiku-4-5")).toBe("Claude");
    expect(engineLabel("openai/gpt-4o-mini")).toBe("GPT");
    expect(engineLabel("Claude")).toBe("Claude");
    expect(engineLabel("4o")).toBe("4o");
  });
});

describe("firstBreath", () => {
  it("says a long first sentence in two at its first comma, and leaves short ones whole", () => {
    expect(firstBreath("Lake Tahoe looks cold and dry this weekend, with highs in the upper thirties.")).toEqual(["Lake Tahoe looks cold and dry this weekend,", "with highs in the upper thirties."]);
    expect(firstBreath("Yes, done.")).toEqual(["Yes, done."]);
    expect(firstBreath("Your packing list is written in your Notes folder on your Mac, done.")).toEqual(["Your packing list is written in your Notes folder on your Mac, done."]);
  });
});
