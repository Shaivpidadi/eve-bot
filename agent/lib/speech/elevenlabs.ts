import { extension, failure, LIMITS, SpeechError, type Speech, type SpeechConfig } from "./index";

/**
 * ElevenLabs behind the same interface (docs/research/charm-spikes.md, C0.2):
 * Scribe to listen, and speech as MP3 or as Opus. Its Opus is 48 kHz Ogg in
 * 20 ms packets, the only rate it offers, which the charm plays at 24 kHz.
 * The key is `BOT_VOICE_KEY`; `BOT_VOICE_NAME` is a voice id.
 */
export function elevenLabsSpeech(config: SpeechConfig, fetcher: typeof fetch = fetch, timeoutMs = 60_000): Speech {
  const send = (path: string, init: RequestInit & { headers?: Record<string, string> }) =>
    fetcher(`${config.baseUrl}${path}`, { ...init, headers: { "xi-api-key": config.apiKey ?? "", ...init.headers }, signal: AbortSignal.timeout(timeoutMs) }).catch((error: unknown) => {
      throw new SpeechError(`The voice provider did not answer: ${error instanceof Error ? error.message : String(error)}.`, 504);
    });
  return {
    name: "ElevenLabs",
    async transcribe(audio, mime, options = {}) {
      if (audio.byteLength === 0) throw new SpeechError("The recording is empty.", 400);
      if (audio.byteLength > LIMITS.audioBytes) throw new SpeechError("That recording is longer than two minutes or so; send a shorter one.", 413);
      const form = new FormData();
      form.append("file", new Blob([audio.slice()], { type: mime }), `speech.${extension(mime)}`);
      form.append("model_id", config.sttModel);
      if (options.language) form.append("language_code", options.language);
      const response = await send("/speech-to-text", { method: "POST", body: form });
      if (!response.ok) throw await failure(response, "transcribe it");
      const body = (await response.json().catch(() => null)) as { text?: unknown } | null;
      if (typeof body?.text !== "string") throw new SpeechError("The voice provider answered without a transcript.", 502);
      return { text: body.text.trim() };
    },
    async speak(text, options = {}) {
      const words = text.trim();
      if (words === "") throw new SpeechError("Nothing to say.", 400);
      const opus = options.format === "opus";
      const voice = encodeURIComponent(options.voice ?? config.voice);
      const response = await send(`/text-to-speech/${voice}?output_format=${opus ? "opus_48000_32" : "mp3_44100_128"}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: words.slice(0, LIMITS.speakChars), model_id: config.ttsModel }),
      });
      if (!response.ok) throw await failure(response, "speak it");
      return { audio: new Uint8Array(await response.arrayBuffer()), mime: opus ? "audio/ogg" : "audio/mpeg" };
    },
  };
}
