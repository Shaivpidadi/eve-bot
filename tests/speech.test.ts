import { describe, expect, it } from "vitest";

import { openAiSpeech, speechConfig, SpeechError } from "../agent/lib/speech/index";

const config = speechConfig({ BOT_VOICE: "hosted", BOT_VOICE_KEY: "sk-test" })!;

function provider(answer: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer(url, init);
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

describe("voice settings", () => {
  it("are off unless hosted or local is chosen, with OpenAI's address and models as the hosted defaults", () => {
    expect(speechConfig({})).toBeNull();
    expect(speechConfig({ BOT_VOICE: "local" })).toBeNull();
    expect(config).toEqual({ provider: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", sttModel: "whisper-1", ttsModel: "tts-1", voice: "alloy" });
    expect(speechConfig({ BOT_VOICE: "local", BOT_VOICE_URL: "http://speaches:8000/v1/", BOT_VOICE_STT_MODEL: "Systran/faster-whisper-small" })).toMatchObject({ baseUrl: "http://speaches:8000/v1", apiKey: null, sttModel: "Systran/faster-whisper-small" });
  });
});

describe("the OpenAI-compatible adapter", () => {
  it("transcribes: a multipart upload with the model and a named file", async () => {
    const { fetcher, calls } = provider(() => Response.json({ text: " Ship the release notes. " }));
    expect(await openAiSpeech(config, fetcher).transcribe(new Uint8Array([1, 2, 3]), "audio/webm;codecs=opus")).toEqual({ text: "Ship the release notes." });
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer sk-test");
    const form = calls[0]!.init.body as FormData;
    expect(form.get("model")).toBe("whisper-1");
    expect((form.get("file") as File).name).toBe("speech.webm");
    expect(form.get("prompt")).toContain("on my Mac");
  });

  it("speaks: JSON in, audio bytes out", async () => {
    const { fetcher, calls } = provider(() => new Response(new Uint8Array([9, 9])));
    expect(await openAiSpeech(config, fetcher).speak("Done.")).toEqual({ audio: new Uint8Array([9, 9]), mime: "audio/mpeg" });
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ model: "tts-1", voice: "alloy", input: "Done." });
  });

  it("says what went wrong in plain words, and refuses empty or oversized input before calling", async () => {
    const refuse = (status: number) => openAiSpeech(config, provider(() => new Response("nope", { status })).fetcher);
    await expect(refuse(401).transcribe(new Uint8Array([1]), "audio/ogg")).rejects.toThrow("refused the key");
    await expect(refuse(429).speak("hi")).rejects.toThrow("busy or out of quota");
    const { fetcher, calls } = provider(() => Response.json({ text: "x" }));
    await expect(openAiSpeech(config, fetcher).transcribe(new Uint8Array(), "audio/ogg")).rejects.toBeInstanceOf(SpeechError);
    await expect(openAiSpeech(config, fetcher).transcribe(new Uint8Array(11 * 1024 * 1024), "audio/ogg")).rejects.toThrow("two minutes");
    expect(calls).toHaveLength(0);
  });

  it("turns an unreachable provider into a sentence", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(openAiSpeech(config, down).speak("hi")).rejects.toThrow("did not answer: fetch failed");
  });
});
