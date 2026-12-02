import { telegramApi } from "./telegram";

/**
 * Voice notes from the paired Telegram chat (plan V3.1; see
 * docs/research/voice-telegram-spike.md). eve's channel does not parse a
 * voice note into an attachment, so it is read from the raw update, fetched
 * from Telegram, and transcribed; the words reach HQ as context, since the
 * channel builds the turn's text from the message itself.
 */
export interface VoiceNote {
  readonly fileId: string;
  readonly seconds: number;
  readonly mime: string;
}

/** The longest voice note transcribed, in seconds (about what fits the 10 MB limit). */
export const MAX_VOICE_SECONDS = 120;

/** The voice note in a raw Telegram message, or null. */
export function voiceNoteOf(raw: unknown): VoiceNote | null {
  const voice = (raw as { voice?: { file_id?: unknown; duration?: unknown; mime_type?: unknown } } | null)?.voice;
  if (typeof voice?.file_id !== "string") return null;
  return { fileId: voice.file_id, seconds: typeof voice.duration === "number" ? voice.duration : 0, mime: typeof voice.mime_type === "string" ? voice.mime_type : "audio/ogg" };
}

/** The voice note's bytes, through the Bot API's getFile. */
export async function downloadVoice(token: string, note: VoiceNote, fetcher: typeof fetch = fetch): Promise<Uint8Array> {
  const file = await telegramApi<{ file_path?: string }>(token, "getFile", { file_id: note.fileId }, { fetch: fetcher });
  if (typeof file.file_path !== "string") throw new Error("Telegram did not say where the voice note is.");
  const response = await fetcher(`https://api.telegram.org/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Telegram would not hand over the voice note (${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

/** What HQ is told about the note, as model-visible context. */
export const voiceContext = (transcript: string): string =>
  `The person sent a voice note instead of typing. Treat its transcript as their message: "${transcript.replaceAll('"', "'")}"`;
