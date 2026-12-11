import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Speaker } from "../agent/lib/charm/speaker";
import { LIMITS, realTimers } from "../agent/lib/charm/types";

/** Paced speech to the charm (plan C1.4). */
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

function rig(packets: number) {
  const binary: number[] = [];
  const texts: Record<string, unknown>[] = [];
  const socket = { sendText: () => undefined, sendBinary: () => binary.push(Date.now()), close: () => undefined };
  const voice = { transcribe: async () => "", speak: async () => Array.from({ length: packets }, () => new Uint8Array([0xf8])) };
  const speaker = new Speaker(socket, voice, realTimers, (message) => texts.push(message as Record<string, unknown>));
  return { speaker, binary, texts };
}

describe("Speaker", () => {
  it("makes the next sentence's voice while the one before plays, and plays them in order", async () => {
    const made: [string, number][] = [];
    const sent: number[] = [];
    const voice = {
      transcribe: async () => "",
      // A local voice: 1 s to make a sentence of 50 packets (1 s of audio).
      speak: async (text: string) => (made.push([text, Date.now()]), await new Promise((resolve) => setTimeout(resolve, 1_000)), Array.from({ length: 50 }, () => new Uint8Array([text.length]))),
    };
    const speaker = new Speaker({ sendText: () => undefined, sendBinary: (p: Uint8Array) => sent.push(p[0]!), close: () => undefined }, voice, realTimers, () => undefined);
    const signal = new AbortController().signal;
    const both = (async () => {
      await speaker.say("One.", signal);
      await speaker.say("Second.", signal);
      await speaker.finish();
    })();
    await vi.advanceTimersByTimeAsync(5_000);
    await both;
    expect(made).toEqual([["One.", 0], ["Second.", 1_000]]);   // made at once, not after the first played out
    expect(sent.slice(48, 52)).toEqual([4, 4, 7, 7]);
  });

  it("sends the cushion at once, then one every 20 ms from the start", async () => {
    const r = rig(LIMITS.prebuffer + 3);
    const done = r.speaker.say("One sentence.", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(r.binary.map((t) => t - r.binary[0]!)).toEqual([...Array(LIMITS.prebuffer).fill(0), 20, 40, 60]);
  });

  it("goes on with the next sentence on the same clock, never a second cushion into a full queue", async () => {
    const r = rig(LIMITS.prebuffer + 5);
    const signal = new AbortController().signal;
    const both = (async () => {
      await r.speaker.say("One.", signal);
      await r.speaker.say("Two.", signal);
      await r.speaker.finish();
    })();
    await vi.advanceTimersByTimeAsync(2_000);
    await both;
    const at = r.binary.map((t) => t - r.binary[0]!);
    // The second sentence's first packet comes 20 ms after the first's last, not in a burst.
    const second = LIMITS.prebuffer + 5;
    expect(at[second]! - at[second - 1]!).toBe(20);
    expect(r.speaker.pacing).toEqual({ lateMs: 0, gaps: 0 });
  });

  it("counts a gap when the next sentence comes after the device ran dry, and starts a fresh cushion", async () => {
    let calls = 0;
    const binary: number[] = [];
    const voice = { transcribe: async () => "", speak: async () => (calls++ === 1 && (await new Promise((resolve) => setTimeout(resolve, 1_000))), Array.from({ length: LIMITS.prebuffer + 2 }, () => new Uint8Array([1]))) };
    const speaker = new Speaker({ sendText: () => undefined, sendBinary: () => binary.push(Date.now()), close: () => undefined }, voice, realTimers, () => undefined);
    const signal = new AbortController().signal;
    const both = (async () => {
      await speaker.say("One.", signal);
      await speaker.say("Late.", signal);
      await speaker.finish();
    })();
    await vi.advanceTimersByTimeAsync(3_000);
    await both;
    expect(speaker.pacing.gaps).toBe(1);
    const second = binary.slice(LIMITS.prebuffer + 2);
    expect(second.slice(0, LIMITS.prebuffer).every((t) => t === second[0])).toBe(true);
  });

  it("starts speech once, gives each sentence its subtitle, and stops only what started", async () => {
    const r = rig(1);
    r.speaker.stop();
    expect(r.texts).toEqual([]);
    const signal = new AbortController().signal;
    await r.speaker.say("Hi.", signal, "Claude · Hi.");
    await r.speaker.say("Bye.", signal);
    r.speaker.stop();
    expect(r.texts).toEqual([
      { type: "tts", state: "start" },
      { type: "tts", state: "sentence_start", text: "Claude · Hi." },
      { type: "tts", state: "sentence_start", text: "Bye." },
      { type: "tts", state: "stop" },
    ]);
    expect(r.speaker.speaking).toBe(false);
  });

  it("makes no voice at all for a turn already stopped", async () => {
    let asked = 0;
    const voice = { transcribe: async () => "", speak: async () => ((asked += 1), [new Uint8Array([0xf8])]) };
    const speaker = new Speaker({ sendText: () => undefined, sendBinary: () => undefined, close: () => undefined }, voice, realTimers, () => undefined);
    await speaker.say("Too late.", AbortSignal.abort());
    expect(asked).toBe(0);
  });

  it("sends nothing more once aborted mid-sentence", async () => {
    const r = rig(100);
    const turn = new AbortController();
    const done = r.speaker.say("Long.", turn.signal);
    await vi.advanceTimersByTimeAsync(100);
    const before = r.binary.length;
    turn.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(before).toBeGreaterThan(3);
    expect(r.binary.length).toBe(before);
  });

  it("gives up on a sentence whose voice stalls, shows it, and shows the rest of the turn without waiting again", async () => {
    const texts: Record<string, unknown>[] = [];
    let asked = 0;
    const voice = { transcribe: async () => "", speak: (_text: string, signal: AbortSignal) => (asked++, new Promise<Uint8Array[]>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stalled"))))) };
    const reports: unknown[] = [];
    const speaker = new Speaker({ sendText: () => undefined, sendBinary: () => undefined, close: () => undefined }, voice, realTimers, (m) => texts.push(m as Record<string, unknown>), (e) => reports.push(e));
    const signal = new AbortController().signal;
    const first = speaker.say("Rome.", signal);
    await vi.advanceTimersByTimeAsync(LIMITS.voiceMs + 1);
    await first;
    await speaker.say("It is the capital.", signal);
    expect(texts).toEqual([
      { type: "tts", state: "start" },
      { type: "tts", state: "sentence_start", text: "Rome." },
      { type: "tts", state: "sentence_start", text: "It is the capital." },
    ]);
    expect(asked).toBe(1);
    expect(reports).toHaveLength(1);
  });
});
