import { oggFromPackets } from "../charm/ogg";

/**
 * Ogg Opus from a WAV, for a speech server that cannot send Opus itself
 * (Speaches answers only mp3, flac, wav or pcm). The charm plays Opus, so the
 * hub encodes it: 20 ms packets, mono, at the WAV's rate when Opus supports
 * it, otherwise resampled to 24 kHz (Piper voices speak at 22.05 kHz).
 */
const OPUS_RATES = [8_000, 12_000, 16_000, 24_000, 48_000] as const;
type OpusRate = (typeof OPUS_RATES)[number];
const FRAME_MS = 20;

/** The samples of a PCM WAV (16-bit integer or 32-bit float), mixed down to mono. */
export function pcmFromWav(wav: Uint8Array): { readonly rate: number; readonly samples: Float32Array } {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  if (wav.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV");
  let format: { readonly code: number; readonly channels: number; readonly rate: number; readonly bits: number } | null = null;
  for (let at = 12; at + 8 <= wav.byteLength; ) {
    const id = tag(at);
    const declared = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") format = { code: view.getUint16(body, true), channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    if (id === "data") {
      if (format === null) throw new Error("WAV data before its format");
      // A streamed WAV does not know its length: 0 or 0xFFFFFFFF, and the data runs to the end.
      const end = declared === 0 || body + declared > wav.byteLength ? wav.byteLength : body + declared;
      const float = format.code === 3 && format.bits === 32;
      if (!float && !(format.code === 1 && format.bits === 16)) throw new Error(`unsupported WAV encoding ${format.code}/${format.bits}`);
      const width = format.bits / 8;
      const frames = Math.floor((end - body) / (width * format.channels));
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i += 1) {
        let sum = 0;
        for (let c = 0; c < format.channels; c += 1) {
          const at = body + (i * format.channels + c) * width;
          sum += float ? view.getFloat32(at, true) : view.getInt16(at, true) / 32_768;
        }
        samples[i] = sum / format.channels;
      }
      return { rate: format.rate, samples };
    }
    at = body + declared + (declared % 2);
  }
  throw new Error("WAV without data");
}

/** Linear resampling: plenty for speech going to a small speaker. */
function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const out = new Float32Array(Math.floor((samples.length * to) / from));
  for (let i = 0; i < out.length; i += 1) {
    const at = (i * from) / to;
    const low = Math.floor(at);
    const high = Math.min(low + 1, samples.length - 1);
    out[i] = samples[low]! + (samples[high]! - samples[low]!) * (at - low);
  }
  return out;
}

export async function oggOpusFromWav(wav: Uint8Array): Promise<Uint8Array> {
  const { rate: source, samples: raw } = pcmFromWav(wav);
  const rate: OpusRate = (OPUS_RATES as readonly number[]).includes(source) ? (source as OpusRate) : 24_000;
  const samples = resample(raw, source, rate);
  const { default: OpusScript } = await import("opusscript");
  const encoder = new OpusScript(rate, 1, OpusScript.Application.VOIP);
  try {
    const frame = (rate * FRAME_MS) / 1000;
    // 1.5 dB under full scale: decoded Opus overshoots a loud voice's peaks, and the charm's DAC clipped them.
    const full = 27_500;
    const packets: Uint8Array[] = [];
    const pcm = Buffer.alloc(frame * 2);
    for (let start = 0; start < samples.length; start += frame) {
      pcm.fill(0);
      for (let i = 0; i < frame && start + i < samples.length; i += 1) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[start + i]!)) * full), i * 2);
      packets.push(new Uint8Array(encoder.encode(pcm, frame)));
    }
    return oggFromPackets(packets, { frameMs: FRAME_MS, inputRate: rate });
  } finally {
    encoder.delete();
  }
}
