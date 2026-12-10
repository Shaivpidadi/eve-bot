import { describe, expect, it } from "vitest";

import { notesMessage, NotesRecorder } from "../agent/lib/charm/notes";
import { packetsFromOgg } from "../agent/lib/charm/ogg";
import type { CharmTimers } from "../agent/lib/charm/types";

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
});

describe("notesMessage", () => {
  it("rounds minutes up to at least 1 and leaves the date placeholder for HQ", () => {
    expect(notesMessage("Ship on Friday.", 0)).toContain("Meeting notes from the charm, 1 min recorded.");
    expect(notesMessage("Ship on Friday.", 60)).toContain("1 min recorded.");
    const msg = notesMessage("Ship on Friday.", 61);
    expect(msg).toContain("Meeting notes from the charm, 2 min recorded.");
    expect(msg).toContain("notes/<date and time> meeting.md");
    expect(msg).toMatch(/\n\nTranscript:\nShip on Friday\.$/);
  });

  it("cuts a long transcript in the middle with an ellipsis while keeping start and end", () => {
    const transcript = "START-" + "x".repeat(400) + "-END";
    const msg = notesMessage(transcript, 180, 360);
    expect(msg.length).toBeLessThanOrEqual(360);
    expect(msg).toContain(" […] ");
    expect(msg).toContain("Transcript:\nSTART-");
    expect(msg.endsWith("-END")).toBe(true);
  });

  it("returns the short nothing-heard message when the transcript is empty", () => {
    expect(notesMessage("", 0)).toBe("Meeting notes from the charm, 1 min recorded, but nothing was heard. Say so in one short sentence.");
    expect(notesMessage("   \n ", 125)).toBe("Meeting notes from the charm, 3 min recorded, but nothing was heard. Say so in one short sentence.");
  });
});
