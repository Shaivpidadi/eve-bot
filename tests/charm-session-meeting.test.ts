import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { packetsFromOgg } from "../agent/lib/charm/ogg";
import { CharmSession } from "../agent/lib/charm/session";
import { realTimers, type CharmHub, type CharmMeetings, type CharmSessionOptions } from "../agent/lib/charm/types";

/** A meeting longer than a Vercel socket: each connection saves its part, the last writes up all of them. */
beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

const speech = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "noise-speech-noise-16k-60ms.ogg")))).packets;

function store(delayMs = 0): CharmMeetings & { kept: Map<string, { n: number; seconds: number; transcript: string }[]> } {
  const kept = new Map<string, { n: number; seconds: number; transcript: string }[]>();
  return {
    kept,
    async save(meeting, part) {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      kept.set(meeting, [...(kept.get(meeting) ?? []).filter((p) => p.n !== part.n), { ...part }].sort((a, b) => a.n - b.n));
    },
    async parts(meeting) {
      return kept.get(meeting) ?? [];
    },
  };
}

function rig(words: string, options: CharmSessionOptions) {
  const texts: Record<string, unknown>[] = [];
  const closed: string[] = [];
  const asked: string[] = [];
  const kept: Promise<unknown>[] = [];
  const reports: unknown[] = [];
  const hub: CharmHub = {
    async *answer() {},
    news: async () => ({ said: [], end: 0 }),
    position: () => 0,
    async *turn(text) {
      asked.push(text);
      yield { kind: "text", delta: "Saved." };
      yield { kind: "done" };
    },
  };
  const socket = { sendText: (text: string) => texts.push(JSON.parse(text)), sendBinary: () => undefined, close: (_code: number, reason: string) => closed.push(reason) };
  const voice = { transcribe: async () => words, speak: async () => [new Uint8Array([0xf8])] };
  const session = new CharmSession(socket, voice, hub, realTimers, "sess", (error) => reports.push(error), undefined, undefined, undefined, {
    ...options,
    keep: (work) => kept.push(work),
  });
  session.onText(JSON.stringify({ type: "hello", version: 1 }));
  return { session, texts, closed, asked, kept, reports };
}

const record = (session: CharmSession, packets: number) => {
  for (let i = 0; i < packets; i += 1) session.onBinary(speech[i % speech.length]!);
};

describe("a meeting over more than one socket", () => {
  it("saves this part a minute before the socket ends, has the board carry on, and the next socket writes up both", async () => {
    const meetings = store();
    const a = rig("first part", { meetings, socketMs: 300_000 });
    a.session.onText('{"type":"notes","state":"start"}');
    record(a.session, 600);
    await vi.advanceTimersByTimeAsync(239_000);
    expect(a.texts.some((t) => t.state === "continue")).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const go = a.texts.find((t) => t.type === "notes" && t.state === "continue") as { meeting: string; part: number };
    expect(go).toMatchObject({ part: 2, meeting: expect.stringMatching(/^m-[a-z0-9-]+$/) });
    expect(a.closed).toEqual(["notes continue"]);
    await Promise.all(a.kept);
    expect(a.asked).toEqual([]);   // nothing written up yet: the meeting goes on
    expect(meetings.kept.get(go.meeting)).toEqual([{ n: 1, seconds: 36, transcript: "first part first part" }]);

    const b = rig("second part", { meetings, socketMs: 300_000 });
    b.session.onText(JSON.stringify({ type: "notes", state: "start", meeting: go.meeting, part: 2 }));
    record(b.session, 600);
    b.session.onText('{"type":"notes","state":"stop"}');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(b.asked).toHaveLength(1);
    expect(b.asked[0]).toMatch(/^Meeting notes from the charm, 2 min recorded\./);
    expect(b.asked[0]).toContain("first part first part second part second part");
    expect(b.texts).toContainEqual(expect.objectContaining({ type: "notes", state: "saved", seconds: 72 }));
  });

});
