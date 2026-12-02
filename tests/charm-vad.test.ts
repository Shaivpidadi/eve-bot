import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { packetsFromOgg } from "../agent/lib/charm/ogg";
import { Endpointer, voiceFlags } from "../agent/lib/charm/vad";

/**
 * End of speech from SILK's voice flags (plan C0.5). The fixture is 1.5 s of
 * pink noise, a spoken question, and 1.5 s of noise, encoded as the device
 * does (ffmpeg libopus, 16 kHz, 60 ms, voip).
 */
const packets = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "noise-speech-noise-16k-60ms.ogg")))).packets;

describe("voiceFlags", () => {
  it("reads three flags per 60 ms packet: silent through the noise, voiced through the speech", () => {
    const flags = packets.map((packet) => voiceFlags(packet)?.join(""));
    expect(flags.slice(0, 25).every((f) => f === "000")).toBe(true);
    expect(flags.slice(25, 50).every((f) => f?.includes("1"))).toBe(true);
    expect(flags.slice(-25).every((f) => f === "000")).toBe(true);
  });

  it("does not guess for packets that are not one-frame SILK", () => {
    expect(voiceFlags(new Uint8Array([0xf8 | 1, 1, 2]))).toBeNull();
    expect(voiceFlags(new Uint8Array([(15 << 3) | 0, 1, 2]))).toBeNull();
    expect(voiceFlags(new Uint8Array([0x58]))).toBeNull();
  });
});

describe("Endpointer", () => {
  it("ends listening 840 ms after the speech, not during the pause between sentences", () => {
    const end = new Endpointer();
    const at = packets.findIndex((packet) => end.push(packet) !== null);
    // Speech ends near packet 88; 14 quiet packets later is 840 ms.
    expect(at).toBeGreaterThan(95);
    expect(at).toBeLessThan(110);
  });

  it("gives up after 8 s with no speech", () => {
    const end = new Endpointer();
    const quiet = packets.slice(0, 20);
    const results = Array.from({ length: 140 }, (_, i) => end.push(quiet[i % 20]!));
    // 8 s of 60 ms packets: the 134th.
    expect(results.indexOf("no-speech")).toBe(133);
    expect(results.includes("speech-ended")).toBe(false);
  });
});
