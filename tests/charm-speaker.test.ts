import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Speaker } from "../agent/lib/charm/speaker";
import { realTimers } from "../agent/lib/charm/types";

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
  it("sends three packets at once, then one every 20 ms from the start", async () => {
    const r = rig(8);
    const done = r.speaker.say("One sentence.", new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    expect(r.binary.map((t) => t - r.binary[0]!)).toEqual([0, 0, 0, 20, 40, 60, 80, 100]);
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
});
