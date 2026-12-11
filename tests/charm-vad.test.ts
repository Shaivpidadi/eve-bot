import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { packetsFromOgg } from "../agent/lib/charm/ogg";
import { END_PAUSE_MS, Endpointer, opusMeter, voiceFlags } from "../agent/lib/charm/vad";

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
  it("ends listening 1.2 s after the speech, not during the pause between sentences", () => {
    const end = new Endpointer();
    const at = packets.findIndex((packet) => end.push(packet) !== null);
    // Speech ends near packet 88; 20 quiet packets later is 1.2 s.
    expect(at).toBeGreaterThan(100);
    expect(at).toBeLessThan(116);
  });

  it("waits through a person's pause mid-request, as the charm heard one", () => {
    // Levels from a real request: "On my MacBook. Open", 0.84 s of the room, then the rest.
    const said = [-52, -52, -25, -23, -31, -32, -28, -30, -33, -34, -32, -34, -45, -50, -32, -34, -52, -52, -38, -37, -52, -29, -31, -34, -35, -35, -41];
    const levels = [...said, ...Array<number>(14).fill(-52), -30, -29, -33, -31, -52];
    let at = -1;
    const end = new Endpointer(60, END_PAUSE_MS, 8_000, () => levels[at] ?? -52);
    const results = levels.map(() => (at += 1, end.push(new Uint8Array([0xbb, 1, 2]))));
    expect(results.includes("speech-ended")).toBe(false);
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

/**
 * The Waveshare AMOLED 1.8 on xiaozhi 2.6 encodes in CELT, which has no voice
 * flag. The fixture is what the board sent after "Hi, ESP": about 3.5 s of the
 * room, "What is the capital of Japan?" from a nearby speaker, then the room.
 */
describe("Endpointer, for a board that sends CELT", () => {
  const board = packetsFromOgg(new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", "board-celt-16k-60ms.ogg")))).packets;

  it("measures the packets and ends listening after the question", async () => {
    expect(board.every((packet) => voiceFlags(packet) === null)).toBe(true);
    const meter = await opusMeter();
    const end = new Endpointer(60, END_PAUSE_MS, 8_000, meter!.level);
    const results = board.map((packet) => end.push(packet));
    meter!.close();
    // The question runs from about packet 60 to 87; 1.2 s of quiet is 20 packets.
    const at = results.indexOf("speech-ended");
    expect(at).toBeGreaterThan(100);
    expect(at).toBeLessThan(116);
    expect(results.includes("no-speech")).toBe(false);
  });

  it("without a meter, hears nothing (what the board got before)", () => {
    const end = new Endpointer();
    expect(board.map((packet) => end.push(packet)).indexOf("no-speech")).toBe(133);
  });

  it("does not add up clicks seconds apart into speech", () => {
    // The room at -56 dB, as the board hears it after a reply, with a knock now and then.
    const clicks = new Set([10, 40, 70, 100]);
    let at = 0;
    const end = new Endpointer(60, END_PAUSE_MS, 8_000, () => (clicks.has(at) ? -30 : -56));
    const results = Array.from({ length: 140 }, () => (at += 1, end.push(new Uint8Array([0xbb, 1, 2]))));
    expect(results.includes("speech-ended")).toBe(false);
    expect(results.indexOf("no-speech")).toBe(133);
  });

  it("hears a word said from the very first packet, as right after a tap", () => {
    let at = 0;
    const end = new Endpointer(60, END_PAUSE_MS, 8_000, () => (at < 10 ? -20 : -56));
    const results = Array.from({ length: 140 }, () => { const r = end.push(new Uint8Array([0xbb, 1, 2])); at += 1; return r; });
    expect(results.includes("speech-ended")).toBe(true);
    expect(results.includes("no-speech")).toBe(false);
  });

  it("does not take a steady noisy room for speech", () => {
    const end = new Endpointer(60, END_PAUSE_MS, 8_000, () => -40);
    const results = Array.from({ length: 140 }, () => end.push(new Uint8Array([0xbb, 1, 2])));
    expect(results.indexOf("no-speech")).toBe(133);
  });
});
