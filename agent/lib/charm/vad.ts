/**
 * When the person has stopped talking (docs/plan/charm.md, C0.5). In the
 * firmware's auto mode (a tap, or the wake word) the device keeps sending
 * audio and the server decides when the turn is over. Opus's speech mode
 * (SILK) starts each 20 ms frame with a voice-activity flag the device's own
 * encoder set (RFC 6716, 4.2.3); reading it takes the first steps of the
 * range decoder (4.1), not a decoder for the audio. A board that encodes in
 * CELT (the Waveshare AMOLED 1.8 on xiaozhi 2.6) sends no flag, so those
 * packets are decoded and measured instead (opusMeter).
 */

/** RFC 6716, 4.1: the range decoder, just far enough to read the first symbols. */
class RangeDecoder {
  private at = 0;
  private rng = 128;
  private rem: number;
  private val: number;

  constructor(private readonly bytes: Uint8Array) {
    this.rem = this.next();
    this.val = 127 - (this.rem >> 1);
    this.normalize();
  }

  private next(): number {
    const byte = this.bytes[this.at] ?? 0;
    this.at += 1;
    return byte;
  }

  private normalize(): void {
    while (this.rng <= 1 << 23) {
      this.rng = this.rng * 256;
      const symbol = (((this.rem << 8) | (this.rem = this.next())) >> 1) & 0xff;
      this.val = ((this.val * 256) + (255 & ~symbol)) & 0x7fffffff;
    }
  }

  /** One symbol whose "1" has probability 1 / 2^logp (ec_dec_bit_logp). */
  bit(logp: number): 0 | 1 {
    const threshold = Math.floor(this.rng / 2 ** logp);
    const one = this.val < threshold;
    if (!one) this.val -= threshold;
    this.rng = one ? threshold : this.rng - threshold;
    this.normalize();
    return one ? 1 : 0;
  }
}

/** The SILK frames' voice flags in one packet, or null when it is not a one-frame SILK packet. */
export function voiceFlags(packet: Uint8Array): (0 | 1)[] | null {
  const toc = packet[0];
  if (toc === undefined || packet.length < 2) return null;
  const config = toc >> 3;
  // Configs 0 to 11 are SILK only; code 0 is one frame per packet, as the device sends.
  if (config > 11 || (toc & 3) !== 0) return null;
  const frames = [1, 1, 2, 3][config % 4]!;
  const decoder = new RangeDecoder(packet.subarray(1));
  return Array.from({ length: frames }, () => decoder.bit(1));
}

/** A packet's loudness in dBFS. */
export type Meter = (packet: Uint8Array) => number;

/** Decodes the device's Opus to measure it; null where opusscript cannot load. */
export async function opusMeter(): Promise<{ readonly level: Meter; close(): void } | null> {
  try {
    const { default: OpusScript } = await import("opusscript");
    const decoder = new OpusScript(16_000, 1, OpusScript.Application.VOIP);
    const level: Meter = (packet) => {
      try {
        const pcm = decoder.decode(Buffer.from(packet));
        const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1);
        let energy = 0;
        for (const sample of samples) energy += sample * sample;
        return samples.length === 0 ? -Infinity : 10 * Math.log10(energy / samples.length / 32_768 ** 2 + 1e-12);
      } catch {
        return -Infinity;
      }
    };
    return { level, close: () => decoder.delete() };
  } catch {
    return null;
  }
}

/** How far above the room's own noise a packet counts as speech. */
const SPEECH_DB = 12;
/** The quietest a room is assumed to start: speech from the first packet would otherwise be taken for the room. */
const ROOM_DB = -45;

/**
 * How long a pause ends a turn. People pause for most of a second mid-request
 * ("On my Mac, open… Terminal in eve-bot"); at 840 ms the charm cut one off
 * there, so the words that reached the AI were half the request.
 */
export const END_PAUSE_MS = 1_200;

/** Ends listening after speech then `silenceMs` of quiet, or after `noSpeechMs` with no speech at all. */
export class Endpointer {
  private voiced = 0;
  private quietMs = 0;
  private heardMs = 0;
  /** The room's noise in dBFS, from the first packet: drops at once to anything quieter, and creeps up so speech barely moves it. */
  private floor: number | null = null;

  constructor(
    private readonly packetMs = 60,
    private readonly silenceMs = END_PAUSE_MS,
    private readonly noSpeechMs = 8_000,
    /** For packets without SILK's flag; without it they count as quiet. */
    private readonly meter: Meter | null = null,
  ) {}

  /** Feeds one packet; "speech-ended", "no-speech", or null while it may go on. */
  push(packet: Uint8Array): "speech-ended" | "no-speech" | null {
    this.heardMs += this.packetMs;
    const flags = voiceFlags(packet);
    const active = flags !== null ? flags.some((flag) => flag === 1) : this.loud(packet);
    if (active) {
      this.voiced += 1;
      this.quietMs = 0;
    } else {
      this.quietMs += this.packetMs;
    }
    // A few voiced packets count as speech; a click or a breath does not.
    if (this.voiced >= 3 && this.quietMs >= this.silenceMs) return "speech-ended";
    // A click or a knock, then quiet: forget it, so ones seconds apart never add up to speech.
    if (this.quietMs >= this.silenceMs) this.voiced = 0;
    if (this.voiced < 3 && this.heardMs >= this.noSpeechMs) return "no-speech";
    return null;
  }

  private loud(packet: Uint8Array): boolean {
    if (this.meter === null) return false;
    const db = this.meter(packet);
    if (!Number.isFinite(db)) return false;
    const floor = this.floor ?? Math.min(db, ROOM_DB);
    this.floor = db < floor ? db : floor + (db - floor) * 0.01;
    return db >= floor + SPEECH_DB;
  }
}
