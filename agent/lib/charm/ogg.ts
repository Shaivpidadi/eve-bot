/**
 * Ogg Opus in pure TypeScript (docs/plan/charm.md, C1.2; RFC 3533 and
 * RFC 7845). The device sends raw Opus packets, which speech services only
 * take inside a container; speech comes back as Ogg Opus, which the device
 * only takes as raw packets.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let r = i << 24;
    for (let bit = 0; bit < 8; bit += 1) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

/** Ogg's CRC-32: polynomial 0x04c11db7, no reflection, zero start and end. */
export function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]!) >>> 0;
  return crc;
}

const CONTINUED = 0x01;

export interface OggOpus {
  /** The input rate the encoder reported, from OpusHead. */
  readonly inputRate: number;
  readonly preSkip: number;
  /** Audio packets, without OpusHead and OpusTags. */
  readonly packets: Uint8Array[];
}

/** The packets of an Ogg Opus file (one stream), or an error naming what is wrong. */
export function packetsFromOgg(bytes: Uint8Array): OggOpus {
  const all: Uint8Array[] = [];
  let pending: Uint8Array[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (bytes[at] !== 0x4f || bytes[at + 1] !== 0x67 || bytes[at + 2] !== 0x67 || bytes[at + 3] !== 0x53) throw new Error(`Not an Ogg page at byte ${at}.`);
    const segments = bytes[at + 26]!;
    const lacing = bytes.subarray(at + 27, at + 27 + segments);
    if ((bytes[at + 5]! & CONTINUED) === 0 && pending.length > 0) pending = [];
    let body = at + 27 + segments;
    for (const size of lacing) {
      pending.push(bytes.subarray(body, body + size));
      body += size;
      if (size < 255) {
        const length = pending.reduce((sum, part) => sum + part.length, 0);
        const packet = new Uint8Array(length);
        let offset = 0;
        for (const part of pending) {
          packet.set(part, offset);
          offset += part.length;
        }
        all.push(packet);
        pending = [];
      }
    }
    if (body > bytes.length) throw new Error("The Ogg file ends inside a page.");
    at = body;
  }
  const head = all[0];
  if (head === undefined || new TextDecoder().decode(head.subarray(0, 8)) !== "OpusHead") throw new Error("Not an Ogg Opus stream.");
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  return { inputRate: view.getUint32(12, true), preSkip: view.getUint16(10, true), packets: all.slice(2) };
}
