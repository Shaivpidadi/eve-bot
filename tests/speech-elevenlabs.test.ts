import { describe, expect, it } from "vitest";

import { elevenLabsSpeech } from "../agent/lib/speech/elevenlabs";
import { openAiSpeech, speechConfig, speechFor } from "../agent/lib/speech/index";

/** ElevenLabs and Opus output (docs/research/charm-spikes.md, C0.2). */
const config = speechConfig({ BOT_VOICE: "elevenlabs", BOT_VOICE_KEY: "xi-test" })!;

function recorder(answer: () => Response) {
  const calls: { url: string; headers: Headers; body: unknown }[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, headers: new Headers(init.headers), body: init.body });
    return answer();
  }) as typeof fetch;
  return { calls, fetcher };
}

describe("speechConfig for ElevenLabs", () => {
  it("needs a key, and defaults to Scribe, Flash and a stock voice", () => {
    expect(speechConfig({ BOT_VOICE: "elevenlabs" })).toBeNull();
    expect(config).toEqual({ provider: "elevenlabs", baseUrl: "https://api.elevenlabs.io/v1", apiKey: "xi-test", sttModel: "scribe_v1", ttsModel: "eleven_flash_v2_5", voice: "JBFqnCBsd6RMkjVDRZzb" });
    expect(speechConfig({ BOT_VOICE: "hosted" })?.provider).toBe("openai");
  });

  it("picks the adapter by provider", async () => {
    expect((await speechFor(config)).name).toBe("ElevenLabs");
    expect((await speechFor(speechConfig({ BOT_VOICE: "hosted" })!)).name).toBe("api.openai.com");
  });
});

describe("elevenLabsSpeech", () => {
  it("transcribes with Scribe, keyed by xi-api-key", async () => {
    const { calls, fetcher } = recorder(() => Response.json({ language_code: "eng", text: " What is on my calendar? " }));
    expect(await elevenLabsSpeech(config, fetcher).transcribe(new Uint8Array([1]), "audio/ogg")).toEqual({ text: "What is on my calendar?" });
    expect(calls[0]!.url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect(calls[0]!.headers.get("xi-api-key")).toBe("xi-test");
    const form = calls[0]!.body as FormData;
    expect(form.get("model_id")).toBe("scribe_v1");
    expect((form.get("file") as File).name).toBe("speech.ogg");
  });

  it("speaks MP3 by default and 48 kHz Opus when asked", async () => {
    const { calls, fetcher } = recorder(() => new Response(new Uint8Array([7])));
    const speech = elevenLabsSpeech(config, fetcher);
    expect(await speech.speak("Done.")).toEqual({ audio: new Uint8Array([7]), mime: "audio/mpeg" });
    expect(await speech.speak("Done.", { format: "opus" })).toEqual({ audio: new Uint8Array([7]), mime: "audio/ogg" });
    expect(calls.map((c) => c.url.split("?")[1])).toEqual(["output_format=mp3_44100_128", "output_format=opus_48000_32"]);
    expect(calls[0]!.url).toContain("/text-to-speech/JBFqnCBsd6RMkjVDRZzb");
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ text: "Done.", model_id: "eleven_flash_v2_5" });
  });

  it("explains a refused key", async () => {
    const { fetcher } = recorder(() => new Response("{}", { status: 401 }));
    await expect(elevenLabsSpeech(config, fetcher).speak("Hi")).rejects.toThrow("refused the key");
  });
});

describe("Opus from the OpenAI-compatible adapter", () => {
  it("asks for opus and labels it Ogg", async () => {
    const { calls, fetcher } = recorder(() => new Response(new Uint8Array([1])));
    const speech = openAiSpeech(speechConfig({ BOT_VOICE: "hosted", BOT_VOICE_KEY: "sk" })!, fetcher);
    expect((await speech.speak("Hi", { format: "opus" })).mime).toBe("audio/ogg");
    expect(JSON.parse(String(calls[0]!.body)).response_format).toBe("opus");
  });
});
