import { oggFromPackets } from "./ogg";
import type { CharmTimers, CharmVoice } from "./types";

/** 60 ms mono Opus packets at 16 kHz, 30 s per chunk, capped at 60 minutes. */
const PACKET_MS = 60;
const DEFAULT_CHUNK_PACKETS = 500;
const DEFAULT_MAX_PACKETS = 60_000;
/** Chunks the speech model doubts were speech are dropped as meeting silence. */
const NO_SPEECH_CUTOFF = 0.6;
const DEFAULT_MAX_CHARS = 18_000;
const MIDDLE_CUT = " […] ";

export interface NotesRecorderOptions {
  readonly transcribe: CharmVoice["transcribe"];
  readonly timers: CharmTimers;
  readonly chunkPackets?: number;
  readonly maxPackets?: number;
  readonly report?: (error: unknown) => void;
}

/**
 * Turns a long stream of Opus packets from Notes mode into one transcript.
 * Chunks are transcribed in the background one at a time, in order, so the
 * speech server is never flooded and the meeting reads as it was spoken.
 */
export class NotesRecorder {
  private readonly transcribe: CharmVoice["transcribe"];
  private readonly timers: CharmTimers;
  private readonly chunkPackets: number;
  private readonly maxPackets: number;
  private readonly report: (error: unknown) => void;

  private pending: Uint8Array[] = [];
  private parts: string[] = [];
  private chain: Promise<void> = Promise.resolve();
  private total = 0;
  private done = false;
  private finishSignal?: AbortSignal;

  constructor(options: NotesRecorderOptions) {
    this.transcribe = options.transcribe;
    this.timers = options.timers;
    this.chunkPackets = Math.max(1, options.chunkPackets ?? DEFAULT_CHUNK_PACKETS);
    this.maxPackets = Math.max(0, options.maxPackets ?? DEFAULT_MAX_PACKETS);
    this.report = options.report ?? (() => undefined);
  }

  /** Accepts one Opus packet from the board; ignored once full or finished. */
  push(packet: Uint8Array): void {
    if (this.done || this.total >= this.maxPackets) return;
    this.pending.push(packet);
    this.total += 1;
    if (this.pending.length >= this.chunkPackets) this.flush();
  }

  /** Audio recorded so far, in whole seconds. */
  get seconds(): number {
    return Math.floor((this.total * PACKET_MS) / 1000);
  }

  /** Reached maxPackets: the caller should stop recording. */
  get full(): boolean {
    return this.total >= this.maxPackets;
  }

  /** Flushes any trailing packets, waits for every queued chunk, and returns the transcript. */
  async finish(signal?: AbortSignal): Promise<string> {
    if (signal !== undefined) this.finishSignal = signal;
    this.done = true;
    this.flush();
    await this.chain;
    return this.parts.join(" ");
  }

  private flush(): void {
    if (this.pending.length === 0) return;
    const packets = this.pending;
    this.pending = [];
    const ogg = oggFromPackets(packets, { frameMs: PACKET_MS });
    this.chain = this.chain.then(async () => {
      const text = await this.transcribeChunk(ogg);
      if (text !== null) this.parts.push(text);
    });
  }

  /** One retry on failure; if both fail, report it and keep a gap rather than lose the meeting. */
  private async transcribeChunk(ogg: Uint8Array): Promise<string | null> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const got = await this.transcribe(ogg, this.finishSignal);
        const heard: { readonly text: string; readonly noSpeech?: number } = typeof got === "string" ? { text: got } : got;
        if ((heard.noSpeech ?? 0) >= NO_SPEECH_CUTOFF) return null;
        const text = heard.text.trim();
        return text === "" ? null : text;
      } catch (error) {
        lastError = error;
        if (this.finishSignal?.aborted) break;
      }
    }
    this.report(lastError);
    return "[inaudible]";
  }
}

/** Formats a finished recording as the message posted to HQ's room. */
export function notesMessage(transcript: string, seconds: number, maxChars = DEFAULT_MAX_CHARS): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const clean = transcript.trim();
  if (clean === "") return `Meeting notes from the charm, ${minutes} min recorded, but nothing was heard. Say so in one short sentence.`;
  // Leave the date for HQ to fill: HQ knows the time, and the hub must not guess a time zone.
  const prefix =
    `Meeting notes from the charm, ${minutes} min recorded. Write them up as a note: a two-line summary, then ` +
    `decisions, then action items with owners where named. Save it with write_file as ` +
    `shared/notes/<date and time> meeting.md (the team's files), then say in one short spoken sentence that it is saved and the ` +
    `single most important point.\n\nTranscript:\n`;
  if (prefix.length + clean.length <= maxChars) return prefix + clean;
  const room = maxChars - prefix.length;
  if (room <= 0) return prefix.slice(0, Math.max(0, maxChars));
  if (room <= MIDDLE_CUT.length) return prefix + clean.slice(0, room);
  const keep = room - MIDDLE_CUT.length;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return prefix + clean.slice(0, head) + MIDDLE_CUT + (tail > 0 ? clean.slice(-tail) : "");
}
