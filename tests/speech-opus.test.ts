import OpusScript from "opusscript";
import { describe, expect, it } from "vitest";

import { packetsFromOgg } from "../agent/lib/charm/ogg";
import { openAiSpeech } from "../agent/lib/speech";
import { oggOpusFromWav, pcmFromWav } from "../agent/lib/speech/opus";

/** A 16-bit PCM WAV of a 440 Hz tone; `streamed` writes the unknown length a streaming server sends. */
function wav(rate: number, seconds: number, channels = 1, streamed = false): Uint8Array<ArrayBuffer> {
  const frames = Math.round(rate * seconds);
  const out = Buffer.alloc(44 + frames * channels * 2);
  out.write("RIFF", 0);
  out.writeUInt32LE(streamed ? 0xffffffff : out.length - 8, 4);
  out.write("WAVEfmt ", 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(streamed ? 0xffffffff : frames * channels * 2, 40);
  for (let i = 0; i < frames; i += 1) for (let c = 0; c < channels; c += 1) out.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12_000), 44 + (i * channels + c) * 2);
  return new Uint8Array(out);
}

describe("Opus for a speech server that cannot send it", () => {
  it("reads a WAV's samples, mixing stereo down and running a streamed one to the end", () => {
    expect(pcmFromWav(wav(24_000, 0.5, 2)).samples.length).toBe(12_000);
    expect(pcmFromWav(wav(16_000, 0.25, 1, true))).toMatchObject({ rate: 16_000 });
    expect(pcmFromWav(wav(16_000, 0.25, 1, true)).samples.length).toBe(4_000);
    expect(() => pcmFromWav(new TextEncoder().encode("{\"detail\":\"no\"}"))).toThrow("not a WAV");
  });

  it("encodes 20 ms packets at the WAV's rate, or at 24 kHz for one Opus has no mode for, that decode back to sound", async () => {
    const kokoro = packetsFromOgg(await oggOpusFromWav(wav(24_000, 1)));
    expect(kokoro.inputRate).toBe(24_000);
    expect(kokoro.packets.length).toBe(50);
    const piper = packetsFromOgg(await oggOpusFromWav(wav(22_050, 1)));
    expect(piper.inputRate).toBe(24_000);
    expect(piper.packets.length).toBe(50);
    const decoder = new OpusScript(24_000, 1);
    const pcm = decoder.decode(Buffer.from(piper.packets[25]!));
    decoder.delete();
    expect(pcm.length).toBe(480 * 2);
    expect(Math.max(...new Int16Array(pcm.buffer, pcm.byteOffset, 480).map(Math.abs))).toBeGreaterThan(3_000);
  });

  it("asks a server that refuses Opus for WAV instead, and hands back Ogg Opus", async () => {
    const formats: string[] = [];
    const fetcher = (async (_url: string, init: RequestInit = {}) => {
      const format = JSON.parse(String(init.body)).response_format as string;
      formats.push(format);
      if (format === "opus") return Response.json({ detail: "Input should be 'mp3', 'flac', 'wav' or 'pcm'" }, { status: 422 });
      return new Response(wav(24_000, 0.2));
    }) as typeof fetch;
    const speech = openAiSpeech({ provider: "openai", baseUrl: "http://speaches/v1", apiKey: null, sttModel: "s", ttsModel: "t", voice: "v" }, fetcher);
    const spoken = await speech.speak("Tokyo.", { format: "opus" });
    expect(formats).toEqual(["opus", "wav"]);
    expect(spoken.mime).toBe("audio/ogg");
    expect(packetsFromOgg(spoken.audio).packets.length).toBe(10);
    await expect(speech.speak("Tokyo.")).resolves.toMatchObject({ mime: "audio/mpeg" });
    expect(formats).toEqual(["opus", "wav", "mp3"]);
  });
});
