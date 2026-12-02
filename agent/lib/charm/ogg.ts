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

const BOS = 0x02;
const EOS = 0x04;
const CONTINUED = 0x01;
/** Opus granule positions count 48 kHz samples, whatever rate was coded. */
const GRANULE_RATE = 48_000;
/** Packets per page: about a second of 60 ms packets, well under a page's 255 segments. */
const PER_PAGE = 16;

function page(packets: readonly Uint8Array[], flags: number, granule: bigint, serial: number, sequence: number): Uint8Array {
  const lacing: number[] = [];
  for (const packet of packets) {
    for (let left = packet.length; ; left -= 255) {
      lacing.push(Math.min(left, 255));
      if (left < 255) break;
    }
  }
  const body = packets.reduce((sum, packet) => sum + packet.length, 0);
  const out = new Uint8Array(27 + lacing.length + body);
  const view = new DataView(out.buffer);
  out.set([0x4f, 0x67, 0x67, 0x53], 0); // "OggS"
  out[5] = flags;
  view.setBigInt64(6, granule, true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  out[26] = lacing.length;
  out.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const packet of packets) {
    out.set(packet, at);
    at += packet.length;
  }
  view.setUint32(22, oggCrc(out), true);
  return out;
}

function opusHead(inputRate: number, preSkip: number): Uint8Array {
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set(new TextEncoder().encode("OpusHead"), 0);
  head[8] = 1; // version
  head[9] = 1; // mono
  view.setUint16(10, preSkip, true);
  view.setUint32(12, inputRate, true);
  return head;
}

function opusTags(): Uint8Array {
  const vendor = new TextEncoder().encode("eve-bot");
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  const view = new DataView(tags.buffer);
  tags.set(new TextEncoder().encode("OpusTags"), 0);
  view.setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  return tags;
}

/** Mono Opus packets of `frameMs` each, as an Ogg Opus file a speech service reads. */
export function oggFromPackets(packets: readonly Uint8Array[], options: { readonly frameMs: number; readonly inputRate?: number; readonly serial?: number }): Uint8Array {
  const serial = options.serial ?? 0x6576_6521;
  const perPacket = BigInt(Math.round((options.frameMs * GRANULE_RATE) / 1000));
  const pages = [page([opusHead(options.inputRate ?? 16_000, 0)], BOS, 0n, serial, 0), page([opusTags()], 0, 0n, serial, 1)];
  let granule = 0n;
  for (let start = 0; start < packets.length || start === 0; start += PER_PAGE) {
    const chunk = packets.slice(start, start + PER_PAGE);
    granule += perPacket * BigInt(chunk.length);
    const last = start + PER_PAGE >= packets.length;
    pages.push(page(chunk, last ? EOS : 0, granule, serial, pages.length));
    if (last) break;
  }
  const out = new Uint8Array(pages.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const p of pages) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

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
