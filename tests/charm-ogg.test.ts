import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { oggCrc, oggFromPackets, packetsFromOgg } from "../agent/lib/charm/ogg";

/**
 * Ogg Opus (plan C1.2). Fixtures: what the device sends, made with ffmpeg
 * (16 kHz, 60 ms), and what ElevenLabs speaks (48 kHz, 20 ms); see
 * docs/research/charm-spikes.md.
 */
const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, "fixtures", "charm", name)));
const DEVICE = fixture("hello-16k-60ms.ogg");
const SPEECH = fixture("speech-48k-20ms.ogg");

/** Each page of a file: its stored CRC, and the bytes with that field zeroed. */
function pages(bytes: Uint8Array): { stored: number; zeroed: Uint8Array; granule: bigint; flags: number }[] {
  const out = [];
  for (let at = 0; at < bytes.length; ) {
    const segments = bytes[at + 26]!;
    const size = 27 + segments + bytes.subarray(at + 27, at + 27 + segments).reduce((sum, s) => sum + s, 0);
    const copy = bytes.slice(at, at + size);
    const view = new DataView(copy.buffer);
    const stored = view.getUint32(22, true);
    view.setUint32(22, 0, true);
    out.push({ stored, zeroed: copy, granule: view.getBigInt64(6, true), flags: copy[5]! });
    at += size;
  }
  return out;
}

describe("Ogg CRC", () => {
  it("matches every page ffmpeg and ElevenLabs wrote", () => {
    for (const file of [DEVICE, SPEECH]) {
      const all = pages(file);
      expect(all.length).toBeGreaterThan(2);
      for (const p of all) expect(oggCrc(p.zeroed)).toBe(p.stored);
    }
  });
});

describe("packetsFromOgg", () => {
  it("reads the device-format fixture: 16 kHz input, 60 ms packets", () => {
    const { inputRate, packets } = packetsFromOgg(DEVICE);
    expect(inputRate).toBe(16_000);
    expect(packets.length).toBeGreaterThan(30);
    // TOC byte: SILK or hybrid configs carrying 60 ms (config % 4 === 3).
    expect(packets.every((p) => (p[0]! >> 3) % 4 === 3)).toBe(true);
  });

  it("reads ElevenLabs speech: 48 kHz input, 20 ms packets", () => {
    const { inputRate, preSkip, packets } = packetsFromOgg(SPEECH);
    expect({ inputRate, preSkip }).toEqual({ inputRate: 48_000, preSkip: 312 });
    expect(packets.length).toBe(133);
    expect(packets.every((p) => p[0]! >> 3 === 15)).toBe(true);
  });

  it("refuses what is not Ogg Opus", () => {
    expect(() => packetsFromOgg(new TextEncoder().encode("not audio"))).toThrow("Not an Ogg page");
    expect(() => packetsFromOgg(DEVICE.subarray(0, DEVICE.length - 10))).toThrow();
  });
});

describe("oggFromPackets", () => {
  it("round-trips the device's packets, with valid CRCs, 48 kHz granules and the end flagged", () => {
    const { packets } = packetsFromOgg(DEVICE);
    const built = oggFromPackets(packets, { frameMs: 60 });
    const again = packetsFromOgg(built);
    expect(again.inputRate).toBe(16_000);
    expect(again.packets).toEqual(packets);
    const all = pages(built);
    for (const p of all) expect(oggCrc(p.zeroed)).toBe(p.stored);
    expect(all[0]!.flags & 0x02).toBe(0x02);
    expect(all.at(-1)!.flags & 0x04).toBe(0x04);
    expect(all.at(-1)!.granule).toBe(BigInt(packets.length * 2880));
  });

  it("laces packets of 255 bytes and more", () => {
    const sizes = [254, 255, 256, 510, 600, 1];
    const packets = sizes.map((size, i) => new Uint8Array(size).fill(i + 1));
    expect(packetsFromOgg(oggFromPackets(packets, { frameMs: 20 })).packets.map((p) => p.length)).toEqual(sizes);
  });

  it("writes a valid file for no packets", () => {
    expect(packetsFromOgg(oggFromPackets([], { frameMs: 60 })).packets).toEqual([]);
  });
});
