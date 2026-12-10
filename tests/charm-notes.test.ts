import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { meetingStamp, notesMessage, NotesRecorder, speechDetector } from "../agent/lib/charm/notes";
import { packetsFromOgg } from "../agent/lib/charm/ogg";
import type { CharmTimers } from "../agent/lib/charm/types";
import type { Meter } from "../agent/lib/charm/vad";

const fakeTimers = (): CharmTimers => ({
  now: () => 1_000,
  sleep: async () => undefined,
  setTimeout: () => 0,
  clearTimeout: () => undefined,
});

const pkt = (i: number) => new Uint8Array([0xf8, i & 0xff]);

describe("NotesRecorder", () => {
  it("cuts chunks at 500 packets by default and flushes the short remainder on finish", async () => {
    const sizes: number[] = [];
    const recorder = new NotesRecorder({
      timers: fakeTimers(),
      transcribe: async (ogg) => (sizes.push(packetsFromOgg(ogg).packets.length), `chunk-${sizes.length}`),
    });
    for (let i = 0; i < 512; i += 1) recorder.push(pkt(i));
    expect(recorder.seconds).toBe(30);
    expect(await recorder.finish()).toBe("chunk-1 chunk-2");
    expect(sizes).toEqual([500, 12]);
  });

  it("transcribes one chunk at a time and keeps spoken order even when earlier chunks are slower", async () => {
    let active = 0;
    let maxActive = 0;
    const started: number[] = [];
    const delays = [40, 5, 1];
    const recorder = new NotesRecorder({
      timers: fakeTimers(),
      chunkPackets: 2,
      transcribe: async (ogg) => {
        const first = packetsFromOgg(ogg).packets[0]![1]!;
        const index = started.length;
        started.push(first);
        maxActive = Math.max(maxActive, ++active);
        await new Promise((resolve) => setTimeout(resolve, delays[index] ?? 0));
        active -= 1;
        return `part-${first}`;
      },
    });
    for (let i = 0; i < 6; i += 1) recorder.push(pkt(i));
    expect(await recorder.finish()).toBe("part-0 part-2 part-4");
    expect(maxActive).toBe(1);
    expect(started).toEqual([0, 2, 4]);
  });

  it("retries a failed chunk once before reporting it and keeping [inaudible]", async () => {
    const reports: unknown[] = [];
    const attempts = new Map<number, number>();
    const recorder = new NotesRecorder({
      timers: fakeTimers(),
      chunkPackets: 2,
      report: (error) => reports.push(error),
      transcribe: async (ogg) => {
        const tag = packetsFromOgg(ogg).packets[0]![1]!;
        const count = (attempts.get(tag) ?? 0) + 1;
        attempts.set(tag, count);
        if (tag === 0 && count === 1) throw new Error("transient");
        if (tag === 2) throw new Error("permanent");
        return tag === 0 ? "recovered" : "after";
      },
    });
    for (let i = 0; i < 6; i += 1) recorder.push(pkt(i));
    expect(await recorder.finish()).toBe("recovered [inaudible] after");
    expect(attempts.get(0)).toBe(2);
    expect(attempts.get(2)).toBe(2);
    expect(reports).toHaveLength(1);
    expect((reports[0] as Error).message).toBe("permanent");
  });

  it("trims text, accepts string and object results, and drops empty or high noSpeech chunks", async () => {
    const replies = ["  First point.  ", "   ", { text: "Background hum.", noSpeech: 0.6 }, { text: "  Second point. ", noSpeech: 0.59 }, { text: "   ", noSpeech: 0.1 }];
    let index = 0;
    const recorder = new NotesRecorder({ timers: fakeTimers(), chunkPackets: 1, transcribe: async () => replies[index++]! });
    for (let i = 0; i < replies.length; i += 1) recorder.push(pkt(i));
    expect(await recorder.finish()).toBe("First point. Second point.");
  });

  it("stops accepting packets at maxPackets and reports full and floored seconds", async () => {
    const seen: number[] = [];
    const recorder = new NotesRecorder({
      timers: fakeTimers(),
      chunkPackets: 20,
      maxPackets: 17,
      transcribe: async (ogg) => (seen.push(packetsFromOgg(ogg).packets.length), "capped"),
    });
    for (let i = 0; i < 16; i += 1) recorder.push(pkt(i));
    expect(recorder.seconds).toBe(0);
    expect(recorder.full).toBe(false);
    recorder.push(pkt(16));
    expect(recorder.seconds).toBe(1);
    expect(recorder.full).toBe(true);
    for (let i = 17; i < 40; i += 1) recorder.push(pkt(i));
    expect(recorder.seconds).toBe(1);
    expect(await recorder.finish()).toBe("capped");
    expect(seen).toEqual([17]);
  });

  it("ignores push after finish", async () => {
    let calls = 0;
    const recorder = new NotesRecorder({ timers: fakeTimers(), chunkPackets: 2, transcribe: async () => `c${++calls}` });
    recorder.push(pkt(0));
    expect(await recorder.finish()).toBe("c1");
    recorder.push(pkt(1));
    recorder.push(pkt(2));
    expect(recorder.seconds).toBe(0);
    expect(await recorder.finish()).toBe("c1");
    expect(calls).toBe(1);
  });

  it("skips silent chunks without transcribing them, while still counting them toward seconds", async () => {
    const seen: number[] = [];
    const recorder = new NotesRecorder({
      timers: fakeTimers(),
      chunkPackets: 10,
      speech: (packets) => packets.some((p) => p[1]! >= 10),
      transcribe: async (ogg) => (seen.push(packetsFromOgg(ogg).packets[0]![1]!), "spoke"),
    });
    for (let i = 0; i < 20; i += 1) recorder.push(pkt(i));
    expect(recorder.seconds).toBe(1);   // 20 × 60 ms = 1.2 s, both chunks counted
    expect(await recorder.finish()).toBe("spoke");
    expect(seen).toEqual([10]);
  });
});

describe("speechDetector", () => {
  it("uses SILK voice flags first, even before a meter loads", () => {
    const silk = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "noise-speech-noise-16k-60ms.ogg")))).packets;
    const detect = speechDetector(() => null);
    expect(detect(silk.slice(0, 20))).toBe(false);
    expect(detect(silk.slice(25, 45))).toBe(true);
  });

  it("falls back to speech while meter is null, then gates non-SILK chunks at floor + 6 dB with >= 2 packets", () => {
    let meter: Meter | null = null;
    const detect = speechDetector(() => meter);
    const celt = (n: number) => Array.from({ length: n }, (_, i) => new Uint8Array([0xbb, i & 0xff, 2]));
    expect(detect(celt(5))).toBe(true);   // meter not loaded yet: send it

    const levels = (arr: number[]): Meter => {
      let at = 0;
      return () => arr[at++] ?? -56;
    };
    meter = levels([-56, -56, -56, -56, -56]);
    expect(detect(celt(5))).toBe(false);  // steady quiet room sets floor = -56
    meter = levels([-56, -30, -56, -56, -56]);
    expect(detect(celt(5))).toBe(false);  // single click (< 2 packets) is dropped
    meter = levels([-56, -49, -49, -56, -56]);
    expect(detect(celt(5))).toBe(true);   // +7 dB above -56 floor (>= 6 dB) for 2 packets
  });
});

describe("notesMessage", () => {
  it("rounds minutes up to at least 1 and leaves the date placeholder for HQ", () => {
    expect(notesMessage("Ship on Friday.", 0)).toContain("Meeting notes from the charm, under a minute recorded. This is a new meeting");
    expect(notesMessage("Ship on Friday.", 60)).toContain("1 min recorded.");
    expect(notesMessage("Ship on Friday.", 8)).toContain("under a minute recorded.");
    const msg = notesMessage("Ship on Friday.", 61);
    expect(msg).toContain("Meeting notes from the charm, 2 min recorded.");
    expect(msg).toContain("shared/notes/<date and time> meeting.md");
    expect(msg).toMatch(/\n\nTranscript:\nShip on Friday\.$/);
  });

  it("cuts a long transcript in the middle with an ellipsis while keeping start and end", () => {
    const transcript = "START-" + "x".repeat(400) + "-END";
    const msg = notesMessage(transcript, 180, 480);
    expect(msg.length).toBeLessThanOrEqual(480);
    expect(msg).toContain(" […] ");
    expect(msg).toContain("Transcript:\nSTART-");
    expect(msg.endsWith("-END")).toBe(true);
  });

  it("returns the short nothing-heard message when the transcript is empty", () => {
    expect(notesMessage("", 0)).toBe("Meeting notes from the charm, under a minute recorded, but nothing was heard. Say so in one short sentence.");
    expect(notesMessage("   \n ", 125)).toBe("Meeting notes from the charm, 3 min recorded, but nothing was heard. Say so in one short sentence.");
  });

  it("names the note by the meeting's end in the owner's timezone, not the sandbox's UTC", () => {
    const end = Date.parse("2026-12-10T18:11:00Z");
    expect(meetingStamp(end, "America/New_York")).toBe("2026-12-10 1311");
    expect(meetingStamp(end, "UTC")).toBe("2026-12-10 1811");
    expect(notesMessage("Ship on Friday.", 60, undefined, "2026-12-10 1311")).toContain("shared/notes/2026-12-10 1311 meeting.md");
  });
});
