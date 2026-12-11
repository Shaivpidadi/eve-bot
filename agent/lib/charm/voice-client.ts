import { packetsFromOgg } from "./ogg";
import type { CharmVoice } from "./types";

/**
 * The charm's voice through eve (docs/plan/charm.md, C3.1): the provider and
 * its key stay in eve's Settings, so the gateway only ever holds the device's
 * short-lived API token. Listening sends the press as Ogg Opus; speaking asks
 * for Ogg Opus and hands the device its raw packets.
 */
export function httpVoice(options: { readonly baseUrl: string; readonly token: () => Promise<string>; readonly language?: string | null; readonly fetcher?: typeof fetch }): CharmVoice {
  const fetcher = options.fetcher ?? fetch;
  const base = `${options.baseUrl.replace(/\/+$/, "")}/bot/v1/voice`;
  const failed = async (response: Response, what: string) => {
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
    return new Error(typeof body?.error === "string" ? body.error : `Could not ${what} (${response.status}).`);
  };
  return {
    async transcribe(ogg, signal) {
      // The board's own language: left to guess per press, Whisper heard "Hey, again" as Portuguese.
      const language = options.language ? `?language=${encodeURIComponent(options.language)}` : "";
      const response = await fetcher(`${base}/transcribe${language}`, {
        method: "POST",
        headers: { authorization: `Bearer ${await options.token()}`, "content-type": "audio/ogg" },
        body: ogg.slice(),
        signal,
      });
      if (!response.ok) throw await failed(response, "transcribe");
      const body = (await response.json()) as { text?: unknown; noSpeech?: unknown; logprob?: unknown };
      const text = typeof body.text === "string" ? body.text : "";
      return { text, ...(typeof body.noSpeech === "number" ? { noSpeech: body.noSpeech } : {}), ...(typeof body.logprob === "number" ? { logprob: body.logprob } : {}) };
    },
    async speak(text, signal) {
      const response = await fetcher(`${base}/speak`, {
        method: "POST",
        headers: { authorization: `Bearer ${await options.token()}`, "content-type": "application/json" },
        body: JSON.stringify({ text, format: "opus" }),
        signal,
      });
      if (!response.ok) throw await failed(response, "speak");
      return packetsFromOgg(new Uint8Array(await response.arrayBuffer())).packets;
    },
  };
}
