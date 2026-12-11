/**
 * Speech to text and text to speech behind one interface (plan, track V):
 * the console's push-to-talk and Telegram voice notes go through it.
 *
 * One adapter covers hosted and local: OpenAI's audio API
 * (`/audio/transcriptions`, `/audio/speech`), which local servers such as a
 * whisper.cpp server or Speaches also speak. Hosted and local differ by
 * address and key, set in Settings (Voice).
 */
/** eve's own words, for a transcription model that takes a prompt; ./vocabulary adds the workspace's names. */
export const EVE_WORDS = "Ask HQ to do it on my Mac. Approve. Deny. Yes, go ahead.";

export interface Speech {
  readonly name: string;
  transcribe(audio: Uint8Array, mime: string, options?: { readonly language?: string; readonly prompt?: string }): Promise<Heard>;
  /** MP3 by default; `opus` is Ogg Opus, which the charm splits into packets. */
  speak(text: string, options?: { readonly voice?: string; readonly format?: SpeechFormat }): Promise<{ readonly audio: Uint8Array; readonly mime: string }>;
}

export type SpeechFormat = "mp3" | "opus";

/**
 * A transcript, and how sure the model was it heard speech, when it says (Whisper's
 * verbose form): the most likely any part held no speech, and the least sure it was
 * of the words (average log probability). A stray sound can come out as a word or two.
 */
export interface Heard {
  readonly text: string;
  readonly noSpeech?: number;
  readonly logprob?: number;
}

/** What one request may carry: about two minutes of compressed speech, and a long paragraph back. */
export const LIMITS = { audioBytes: 10 * 1024 * 1024, speakChars: 4_000 } as const;
/** The recordings a browser or Telegram sends. */
export const AUDIO_TYPES = ["audio/webm", "audio/mp4", "audio/ogg", "audio/mpeg", "audio/wav"] as const;

export class SpeechError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "SpeechError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

export interface SpeechConfig {
  /** OpenAI's audio API (hosted, or a local server speaking it), or ElevenLabs. */
  readonly provider: "openai" | "elevenlabs";
  readonly baseUrl: string;
  readonly apiKey: string | null;
  readonly sttModel: string;
  readonly ttsModel: string;
  readonly voice: string;
}

/** Voice settings, or null when voice is off (the default). */
export function speechConfig(env: Env = process.env): SpeechConfig | null {
  const mode = env.BOT_VOICE?.trim().toLowerCase();
  if (mode === "elevenlabs") {
    const key = env.BOT_VOICE_KEY?.trim();
    if (!key) return null;
    return {
      provider: "elevenlabs",
      baseUrl: (env.BOT_VOICE_URL?.trim() || "https://api.elevenlabs.io/v1").replace(/\/+$/, ""),
      apiKey: key,
      sttModel: env.BOT_VOICE_STT_MODEL?.trim() || "scribe_v1",
      ttsModel: env.BOT_VOICE_TTS_MODEL?.trim() || "eleven_flash_v2_5",
      voice: env.BOT_VOICE_NAME?.trim() || "JBFqnCBsd6RMkjVDRZzb",
    };
  }
  if (mode !== "hosted" && mode !== "local") return null;
  const url = env.BOT_VOICE_URL?.trim() || (mode === "hosted" ? "https://api.openai.com/v1" : "");
  if (url === "") return null;
  return {
    provider: "openai",
    baseUrl: url.replace(/\/+$/, ""),
    apiKey: env.BOT_VOICE_KEY?.trim() || null,
    sttModel: env.BOT_VOICE_STT_MODEL?.trim() || "whisper-1",
    ttsModel: env.BOT_VOICE_TTS_MODEL?.trim() || "tts-1",
    voice: env.BOT_VOICE_NAME?.trim() || "alloy",
  };
}

/** The adapter for a configuration. */
export async function speechFor(config: SpeechConfig): Promise<Speech> {
  if (config.provider === "elevenlabs") return (await import("./elevenlabs")).elevenLabsSpeech(config);
  return openAiSpeech(config);
}

export const extension = (mime: string) => ({ "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/wav": "wav" })[mime.split(";")[0]!.trim()] ?? "bin";

export async function failure(response: Response, what: string): Promise<SpeechError> {
  const detail = (await response.text().catch(() => "")).slice(0, 200);
  if (response.status === 401 || response.status === 403) return new SpeechError(`The voice provider refused the key (${response.status}). Check Settings, Voice.`, 502);
  if (response.status === 413) return new SpeechError("That recording is too large for the voice provider.", 413);
  if (response.status === 429) return new SpeechError("The voice provider is busy or out of quota; try again in a minute.", 503);
  return new SpeechError(`The voice provider could not ${what} (${response.status})${detail ? `: ${detail}` : ""}.`, 502);
}

/** Voice servers that refused Opus once (Speaches): each later sentence asks for WAV straight away, a round trip saved. */
const NO_OPUS = new Set<string>();

/** The OpenAI-compatible adapter. No retries: a 4xx will not change, and the person can press again. */
export function openAiSpeech(config: SpeechConfig, fetcher: typeof fetch = fetch, timeoutMs = 60_000): Speech {
  const auth: Record<string, string> = config.apiKey === null ? {} : { authorization: `Bearer ${config.apiKey}` };
  const send = (path: string, init: RequestInit & { headers?: Record<string, string> }) =>
    fetcher(`${config.baseUrl}${path}`, { ...init, headers: { ...auth, ...init.headers }, signal: AbortSignal.timeout(timeoutMs) }).catch((error: unknown) => {
      throw new SpeechError(`The voice provider did not answer: ${error instanceof Error ? error.message : String(error)}.`, 504);
    });
  return {
    name: new URL(config.baseUrl).host,
    async transcribe(audio, mime, options = {}) {
      if (audio.byteLength === 0) throw new SpeechError("The recording is empty.", 400);
      if (audio.byteLength > LIMITS.audioBytes) throw new SpeechError("That recording is longer than two minutes or so; send a shorter one.", 413);
      const form = new FormData();
      form.append("file", new Blob([audio.slice()], { type: mime }), `speech.${extension(mime)}`);
      form.append("model", config.sttModel);
      if (options.language) form.append("language", options.language);
      // Whisper reads this as what came before: it spells eve's own words ("Mac", not "map";
      // "approve", not "a proof") and holds it to the language people speak to it in.
      form.append("prompt", options.prompt ?? EVE_WORDS);
      form.append("response_format", "verbose_json");
      let response = await send("/audio/transcriptions", { method: "POST", body: form });
      // A model without the verbose form (OpenAI's newer transcribe models) answers 400: ask for plain JSON.
      if (response.status === 400) {
        form.set("response_format", "json");
        response = await send("/audio/transcriptions", { method: "POST", body: form });
      }
      if (!response.ok) throw await failure(response, "transcribe it");
      const body = (await response.json().catch(() => null)) as { text?: unknown; segments?: { no_speech_prob?: unknown; avg_logprob?: unknown }[] } | null;
      if (typeof body?.text !== "string") throw new SpeechError("The voice provider answered without a transcript.", 502);
      const numbers = (key: "no_speech_prob" | "avg_logprob") => (Array.isArray(body.segments) ? body.segments.map((segment) => segment?.[key]).filter((n): n is number => typeof n === "number") : []);
      const noSpeech = numbers("no_speech_prob");
      const logprob = numbers("avg_logprob");
      return { text: body.text.trim(), ...(noSpeech.length > 0 ? { noSpeech: Math.max(...noSpeech) } : {}), ...(logprob.length > 0 ? { logprob: Math.min(...logprob) } : {}) };
    },
    async speak(text, options = {}) {
      const words = text.trim();
      if (words === "") throw new SpeechError("Nothing to say.", 400);
      const request = (format: SpeechFormat | "wav") =>
        send("/audio/speech", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: config.ttsModel, voice: options.voice ?? config.voice, input: words.slice(0, LIMITS.speakChars), response_format: format }),
        });
      const knownNoOpus = options.format === "opus" && NO_OPUS.has(config.baseUrl);
      const response = knownNoOpus ? null : await request(options.format ?? "mp3");
      // A local server without Opus (Speaches) refuses the format: take WAV and encode Opus here.
      if (options.format === "opus" && (response === null || response.status === 400 || response.status === 422)) {
        NO_OPUS.add(config.baseUrl);
        const wav = await request("wav");
        if (!wav.ok) throw await failure(wav, "speak it");
        const { oggOpusFromWav } = await import("./opus");
        const audio = await oggOpusFromWav(new Uint8Array(await wav.arrayBuffer())).catch((error: unknown) => {
          throw new SpeechError(`The voice provider's audio could not be turned into Opus: ${error instanceof Error ? error.message : String(error)}.`, 502);
        });
        return { audio, mime: "audio/ogg" };
      }
      if (response === null || !response.ok) throw await failure(response!, "speak it");
      return { audio: new Uint8Array(await response.arrayBuffer()), mime: options.format === "opus" ? "audio/ogg" : "audio/mpeg" };
    },
  };
}
