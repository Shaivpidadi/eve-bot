import { oggFromPackets } from "./ogg";
import type { CharmTimers, CharmVoice } from "./types";
import { voiceFlags, type Meter } from "./vad";
import { defaultTimezone } from "../schedule";

/** 60 ms mono Opus packets at 16 kHz, 30 s per chunk, capped at 60 minutes. */
const PACKET_MS = 60;
const DEFAULT_CHUNK_PACKETS = 500;
const DEFAULT_MAX_PACKETS = 60_000;
/** Chunks the speech model doubts were speech are dropped as meeting silence. */
const NO_SPEECH_CUTOFF = 0.6;
/** Gentler than Endpointer's 12 dB: a dropped chunk loses speech, an extra STT call is cheap. */
const NOTES_SPEECH_DB = 6;
const ROOM_DB = -45;
const MIN_VOICED_PACKETS = 2;
const DEFAULT_MAX_CHARS = 18_000;
const MIDDLE_CUT = " […] ";

export interface NotesRecorderOptions {
  readonly transcribe: CharmVoice["transcribe"];
  readonly timers: CharmTimers;
  readonly chunkPackets?: number;
  readonly maxPackets?: number;
  /** Whether a flushed chunk holds speech; silent chunks skip transcription. */
  readonly speech?: (packets: readonly Uint8Array[]) => boolean;
  readonly report?: (error: unknown) => void;
}

/**
 * Tells whether a Notes chunk holds speech: SILK voice flags first, else loudness (dBFS)
 * above a tracked room floor (+6 dB). Assumes speech until a meter is loaded (or if decode fails).
 */
export function speechDetector(getMeter: () => Meter | null): (packets: readonly Uint8Array[]) => boolean {
  let floor: number | null = null;
  return (packets) => {
    if (packets.length === 0) return false;
    const meter = getMeter();
    let voiced = 0;
    let measured = 0;
    for (const packet of packets) {
      const flags = voiceFlags(packet);
      if (flags !== null) {
        measured += 1;
        if (flags.some((flag) => flag === 1)) voiced += 1;
        continue;
      }
      if (meter === null) return true;
      const db = meter(packet);
      if (!Number.isFinite(db)) continue;
      measured += 1;
      const base = floor ?? Math.min(db, ROOM_DB);
      floor = db < base ? db : base + (db - base) * 0.01;
      if (db >= base + NOTES_SPEECH_DB) voiced += 1;
    }
    return measured === 0 || voiced >= MIN_VOICED_PACKETS;
  };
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
  private readonly speech?: (packets: readonly Uint8Array[]) => boolean;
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
    this.speech = options.speech;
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
    if (this.speech !== undefined && !this.speech(packets)) return;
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
/** When a meeting ended, as its note is named: "2026-12-10 1311", in the owner's timezone (HQ's sandbox runs on UTC). */
export function meetingStamp(now = Date.now(), zone = defaultTimezone()): string {
  const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, ...options }).format(now);
  return `${part({ year: "numeric", month: "2-digit", day: "2-digit" })} ${part({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).replace(":", "")}`;
}

export function notesMessage(transcript: string, seconds: number, maxChars = DEFAULT_MAX_CHARS, when?: string): string {
  const length = seconds < 60 ? "under a minute" : `${Math.ceil(seconds / 60)} min`;
  const clean = transcript.trim();
  if (clean === "") return `Meeting notes from the charm, ${length} recorded, but nothing was heard. Say so in one short sentence.`;
  const prefix =
    // A new meeting, said so: a model that sees two such asks in a row may redo the last one instead.
    `Meeting notes from the charm, ${length} recorded. This is a new meeting: write up only the transcript below, ` +
    `and leave earlier notes as they are. Write it as a note: a two-line summary, then ` +
    `decisions, then action items with owners where named. Save it with write_file as ` +
    `shared/notes/${when ?? "<date and time>"} meeting.md (the team's files), then say in one short spoken sentence that it is saved and the ` +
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
