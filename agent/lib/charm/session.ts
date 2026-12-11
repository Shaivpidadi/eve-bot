import { randomUUID } from "node:crypto";

import { captionFor, darkTheme, emotion, encodeServerMessage, parseDeviceMessage, serverHello, type ServerMessage } from "./frames";
import { oggFromPackets } from "./ogg";
import { isBareAnswer, matchAnswer, planAsk } from "./asks";
import { followReply } from "./reply";
import { NotesRecorder, meetingStamp, notesMessage, speechDetector } from "./notes";
import { END_PAUSE_MS, Endpointer, opusMeter } from "./vad";
import { Speaker } from "./speaker";
import { LIMITS, type CharmAsk, type CharmHub, type CharmSessionOptions, type CharmSocket, type CharmTimers, type CharmVoice } from "./types";

export const APOLOGY = "Sorry, something went wrong. Try again?";
/** Said when Approve or Deny is tapped and nothing waits any more. */
export const NOTHING_WAITING = "Nothing is waiting for your OK now.";
/** Said when a turn heard words and ended with nothing to say (an answered sign-off): the board leaves its turn only when speech stops. */
export const OKAY = "Okay.";
/** "Take notes", "start taking meeting notes", "could you take some notes": the charm records the meeting instead. */
export const NOTES_START = /^(?:(?:hey|ok|okay|can you|could you|please|now)[\s,]+)*(?:start|take|begin)\s+(?:taking\s+)?(?:the\s+|some\s+|meeting\s+|my\s+)*notes?\b/i;

/** How long a turn may stay thinking before the face switches from thinking to overwhelmed (ms). */
export const OVERWHELMED_MS = 15_000;
const OVERWHELMED_CALLS = 3;

const PRAISE = /\b(?:thanks?|thank you|thx|love you|love this|good job|great job|nice job|nice work|well done|awesome|amazing|you'?re the best|you rock|appreciate (?:it|you))\b/i;
const NOT_PRAISE = /\bno,?\s+thanks?\b|\bno,?\s+thank you\b|\b(?:thanks?|thank you)[,.\s]+(?:but|however|though)\b|\b(?:not|don'?t|never)\s+(?:a\s+)?(?:love|good job|great job|awesome|amazing)\b/i;
const STRESSED = /\b(?:overwhelmed|stressed(?:\s+out)?|drowning|so much to do|too many meetings|exhausted|burn(?:ed|t) out|crazy day|swamped|freaking out)\b/i;
const NOT_STRESSED = /\b(?:not|never|no longer)\s+(?:feeling\s+)?(?:overwhelmed|stressed|exhausted|swamped|burn(?:ed|t) out)\b/i;

/** Mood implied by what the person said ("loving" for thanks/praise, "overwhelmed" for stress), or null. */
export function moodForWords(words: string): "loving" | "overwhelmed" | null {
  if (PRAISE.test(words) && !NOT_PRAISE.test(words)) return "loving";
  if (STRESSED.test(words) && !NOT_STRESSED.test(words)) return "overwhelmed";
  return null;
}

/** One short line for the charm's "Notes saved" card: last sentence, without a leading "Saved -", capitalised, clipped at a word. */
export function noteSummary(reply: string | null | undefined, max = 90): string {
  const text = (reply ?? "").trim().replace(/\s+/g, " ");
  if (text === "") return "";
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const last = (sentences.at(-1) ?? text).replace(/^saved\s*(?:[\u2014\u2013:-]+\s*)/i, "").trim();
  if (last === "") return "";
  const titled = last[0]!.toUpperCase() + last.slice(1);
  if (titled.length <= max) return titled;
  const cut = titled.slice(0, max - 3);
  const space = cut.lastIndexOf(" ");
  return `${(space > 20 ? cut.slice(0, space) : cut).replace(/[,;:\s-]+$/, "")}...`;
}

interface PendingNote {
  readonly seconds: number;
  readonly transcript: Promise<string>;
}

/**
 * What was heard, without the wake word the board says it woke on ("Hi, ESP. Approve." is "Approve.").
 * Matched on letters alone, so "Hi,ESP" from the board finds "Hi, E.S.P." from speech to text.
 */
export function withoutWake(words: string, wake: string | null): string {
  const want = (wake ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  if (want === "") return words;
  let at = 0;
  let matched = 0;
  while (at < words.length && matched < want.length) {
    const char = words[at]!.toLowerCase();
    if (/[\p{L}\p{N}]/u.test(char)) {
      if (char !== want[matched]) return words;
      matched += 1;
    }
    at += 1;
  }
  return matched === want.length ? words.slice(at).replace(/^[\s\p{P}]+/u, "") : words;
}

/**
 * In the few seconds after a reply the charm listens with no wake word and no
 * press, so any sound can start a turn ("Bop bop."). There, what the model
 * itself doubts was speech is let go. Measured on the local Whisper: real short
 * answers ("Yes.", "Deny.", "Thanks.") scored no-speech at most 0.16 and log
 * probability no lower than -0.78, with room noise too; these leave a margin.
 */
export const FOLLOW_UP_NO_SPEECH = 0.4;
export const FOLLOW_UP_LOGPROB = -1.0;

/** How much of what was heard while it spoke goes before a listen that talked over it: 1 s of 60 ms packets. */
const BARGE_PACKETS = 16;

/** How long past its wait a listen the server ends may run when the board sends no audio at all. */
export const LISTEN_GRACE_MS = 10_000;

export type SessionState = "hello" | "idle" | "listening" | "notes" | "thinking" | "speaking" | "closed";

/**
 * One charm conversation over one socket (docs/plan/charm.md, C1.4):
 * hello → idle → listening → thinking → speaking → idle, with an abort from
 * anywhere. Closes when no hello comes within 10 s, and after 45 s idle,
 * which keeps under Vercel's cap and lets the device sleep.
 */
export class CharmSession {
  state: SessionState = "hello";
  /** Turns begun on this connection: news read before one began is stale once it has. */
  turns = 0;
  private packets: Uint8Array[] = [];
  private timer: unknown = null;
  private turn: AbortController | null = null;
  /** A question the next press answers (see ./asks). */
  private pending: CharmAsk | null = null;
  /** Set in the firmware's auto and realtime modes, where the server decides when the person is done. */
  private endpointer: Endpointer | null = null;
  /** A turn just ended, so the next listen is the follow-up window. */
  private replied = false;
  /** Approve or Deny was tapped: the listen the board starts after it is not a request. */
  private tapped = false;
  /** The device's listening mode, to listen again after a sound that held no words. */
  private mode: string | null = null;
  /** The turn heard no words (a beep, a knock): the device is still listening, so the session listens on. */
  private again = false;
  /** Loudness for a board whose packets carry no voice flag (./vad), loaded at hello. */
  private meter: { level(packet: Uint8Array): number; close(): void } | null = null;
  private readonly speaker: Speaker;
  /** The wake word the board last woke on: said before a request, and nothing to answer on its own. */
  private wake: string | null = null;
  /** When listening on after sounds that were not words stops: each knock no longer buys another 8 s. */
  private againUntil: number | null = null;
  /** This listen is the follow-up window after a reply: no wake word or press started it. */
  private followUp = false;
  /** When the turn under way started, its words were heard, its first sentence was ready, and its voice began (ms). */
  private marks: { start: number; heard?: number; model?: number; tools?: number; sentence?: number; voice?: number } | null = null;
  /** Alerts held while the mic is open or a turn is under way: an alert's chime, heard, became "Beep beep." sent to HQ. */
  private held: ServerMessage[] = [];
  /** Just connected: news is held until the board has had its moment to ask to listen (a press does). */
  private fresh = false;
  /** A meeting being recorded (Notes mode), and the timer that tells the board the line is still open. */
  private notes: NotesRecorder | null = null;
  private notesAlive: unknown = null;
  /** The meeting being recorded and this connection's part of it; parts past the first came over earlier sockets. */
  private meeting: { readonly id: string; readonly n: number } | null = null;
  /** When this connection saves its part and has the board carry on: only where sockets end (Vercel). */
  private rollover: unknown = null;
  private readonly openedAt: number;
  /**
   * Realtime mode (the board cancels its own echo): its mic stays open while it speaks. The last moments are kept,
   * so a person who talks over the reply, and so starts a listen, is heard from their first word.
   */
  private recent: Uint8Array[] = [];

  constructor(
    private readonly socket: CharmSocket,
    private readonly voice: CharmVoice,
    private readonly hub: CharmHub,
    private readonly timers: CharmTimers,
    private readonly sessionId: string,
    /** Where a failed turn is reported; the person only hears an apology. */
    private readonly report: (error: unknown) => void = () => undefined,
    /** Called when a turn is over and the charm has heard it (the gateway moves its place in the room). */
    private readonly afterTurn: () => void = () => undefined,
    /** What still waits for a person's approval in the room: answered before a new request, which would only queue behind it. */
    private readonly waiting: () => Promise<readonly CharmAsk[]> = async () => [],
    /** One line per turn on where its time went, to tell a slow transcription from a slow HQ or a slow voice. */
    private readonly trace: (line: string) => void = () => undefined,
    private readonly options: CharmSessionOptions = {},
  ) {
    this.openedAt = timers.now();
    this.speaker = new Speaker(socket, voice, timers, (message) => this.send(message), (error) => this.report(error));
    this.arm(LIMITS.helloMs, "no hello");
  }

  onText(frame: string): void {
    const message = parseDeviceMessage(frame);
    if (message === null || this.state === "closed") return;
    if (message.type === "hello") {
      this.trace("hello");
      this.send(serverHello());
      this.fresh = true;
      this.timers.setTimeout(() => {
        this.fresh = false;
        if (this.state === "idle") for (const held of this.held.splice(0)) this.send(held);
      }, LIMITS.newsAfterHelloMs);
      // Always dark: black is off on the AMOLED, so the screen's rounded edges disappear into the case.
      if (message.mcp) this.send(darkTheme());
      this.toIdle();
      if (this.meter === null) void this.loadMeter();
    } else if (this.state === "hello") {
      return;
    } else if (message.type === "notes") {
      if (message.state === "start") this.startNotes(message.resume);
      else this.stopNotes();
    } else if (message.type === "abort") {
      this.abort("the charm sent abort");
    } else if (message.type === "listen" && message.state === "detect" && (message.text === "approve" || message.text === "deny")) {
      // Approve or Deny tapped on the screen: the board says it as a wake word, then starts listening.
      // A turn still speaking (the question's own line) stops first: two turns never share the speaker.
      this.abort("Approve or Deny was tapped");
      this.tapped = true;
      void this.answer([], message.text);
    } else if (message.type === "listen" && message.state === "detect") {
      this.wake = message.text;
    } else if (message.type === "listen" && message.state === "start") {
      if (this.tapped || this.state === "notes") return;   // a meeting being recorded is not a new request
      this.abort("the charm listened again");
      this.againUntil = null;   // a new press: its own window
      // After a reply the device listens for a follow-up, long enough to think of one: a conversation goes on without a press.
      this.followUp = this.replied;
      // Talked over: what they said before the board knew is already here, not lost to the new listen.
      const before = this.recent.splice(0);
      this.listen(message.mode, this.replied ? 10_000 : 8_000);
      this.replied = false;
      for (const packet of before) this.onBinary(packet);
    } else if (message.type === "listen" && message.state === "stop" && this.state === "listening") {
      void this.answer(this.packets);
    }
  }

  onBinary(data: Uint8Array): void {
    if (this.state === "notes" && this.notes !== null) {
      this.notes.push(data);
      if (this.notes.full) {   // an hour: stopped here, and the board told
        this.send({ type: "notes", state: "stop" });
        this.stopNotes();
      }
      return;
    }
    if (this.state !== "listening") {
      if (this.mode === "realtime" && this.state === "speaking") this.recent = [...this.recent.slice(1 - BARGE_PACKETS), data];
      return;
    }
    if (this.packets.length < LIMITS.maxPackets) this.packets.push(data);
    const heard = this.endpointer?.push(data) ?? null;
    if (heard === "speech-ended") void this.answer(this.packets);
    else if (heard === "no-speech") {
      // Nothing said after a tap or a reply: the conversation is over, and the device can sleep.
      this.trace(`closing: no speech${this.followUp ? " after the reply" : ""}`);
      this.onClose();
      this.socket.close(1000, "no speech");
    }
  }

  /** The socket went away: stop everything. A turn already sent goes on in eve. */
  onClose(): void {
    if (this.state !== "closed") this.trace(`closed while ${this.state}`);
    // A turn cut here still goes on in eve; its reply waits for the next connection's news.
    if (this.turn !== null) this.report(new Error(`Turn cut while ${this.state}: the charm disconnected.`));
    // A meeting cut off (Wi-Fi lost, the battery out) is still written up: what was recorded goes to HQ, its reply waits as news.
    const notes = this.notes;
    this.notes = null;
    this.timers.clearTimeout(this.notesAlive);
    this.timers.clearTimeout(this.rollover);
    if (notes !== null) {
      const note = this.written(notes);
      this.keep(
        note.transcript
          .then(async (transcript) => {
            if (transcript.trim() === "") return;
            for await (const _event of this.hub.turn(notesMessage(transcript, note.seconds, undefined, meetingStamp()), new AbortController().signal));
          })
          .catch(this.report),
      );
    }
    this.meter?.close();
    this.meter = null;
    this.turn?.abort();
    this.turn = null;
    this.disarm();
    this.state = "closed";
  }

  private async loadMeter(): Promise<void> {
    const meter = await opusMeter();
    if (meter === null) return;
    if (this.state === "closed" || this.meter !== null) meter.close();
    else this.meter = meter;
  }

  /** Where an ask still open opened in the room, so the charm's place there stays before it; null when none is. */
  openAskCursor(): number | null {
    return this.pending?.cursor ?? null;
  }

  private listen(mode: string | null, wait: number): void {
    this.state = "listening";
    this.packets = [];
    this.mode = mode;
    this.endpointer = mode === "auto" || mode === "realtime" ? new Endpointer(60, END_PAUSE_MS, wait, (packet) => this.meter?.level(packet) ?? -Infinity) : null;
    this.disarm();
    // The endpointer counts the board's audio, so a board that sends none (it took the turn as over) would
    // leave this listen open for good, and the charm deaf to its wake word. A clock ends it too.
    if (this.endpointer !== null) this.arm(wait + LISTEN_GRACE_MS, "no speech");
  }

  /** Offers an approval found waiting when the charm connects: the next words or tap answer it. */
  offer(ask: CharmAsk): void {
    this.pending = ask;
    const alert = planAsk(ask).alert;
    if (alert !== undefined) this.notify(alert);
  }

  private async answer(packets: readonly Uint8Array[], tap?: string, note?: PendingNote): Promise<void> {
    this.state = "thinking";
    this.endpointer = null;
    this.disarm();   // the listen's clock: a turn takes as long as it takes, and ends in toIdle's timer
    const turn = new AbortController();
    this.turn = turn;
    this.turns += 1;
    const marks: { start: number; heard?: number; model?: number; tools?: number; sentence?: number; voice?: number } = { start: this.timers.now() };
    this.marks = marks;
    const say = (sentence: string, subtitle: string) => {
      marks.sentence ??= this.timers.now();
      this.state = "speaking";
      return this.speaker.say(sentence, turn.signal, subtitle);
    };
    // The board hangs up after 120 s with nothing from here (stock firmware): a long job, or a meeting's
    // transcript still being made, keeps it with the thinking (or overwhelmed) face.
    let alive: unknown = null;
    let heavyTimer: unknown = null;
    let heavy = false;
    let calls = 0;
    let endMood: "loving" | "sparkle" | "overwhelmed" | null = null;
    const markHeavy = () => {
      if (heavy || this.turn !== turn || turn.signal.aborted || this.state !== "thinking") return;
      heavy = true;
      this.send(emotion("overwhelmed"));
    };
    const nudge = () => {
      alive = this.timers.setTimeout(() => {
        if (this.turn !== turn || turn.signal.aborted) return;
        if (this.state === "thinking") this.send(emotion(heavy ? "overwhelmed" : "thinking"));
        nudge();
      }, LIMITS.nudgeMs);
    };
    nudge();
    try {
      let words: string;
      if (note !== undefined) {
        const transcript = (await note.transcript).trim();
        marks.heard = this.timers.now();
        if (turn.signal.aborted) return;
        if (transcript === "") {
          this.send({ type: "notes", state: "empty", seconds: note.seconds });
          return;
        }
        words = notesMessage(transcript, note.seconds, undefined, meetingStamp());
      } else {
        words = tap ?? (packets.length === 0 ? "" : withoutWake(await this.heard(packets, turn.signal), this.wake));
        marks.heard = this.timers.now();
        if (turn.signal.aborted) return;
        if (tap === undefined && words !== "") this.trace(`heard "${words.slice(0, 60)}"${this.followUp ? " after a reply" : ""}`);
      }
      if (words === "") {
        // The board is still listening (its alert sound, a knock): listen on, rather than leave it unheard.
        const listening = tap === undefined && packets.length > 0 && (this.mode === "auto" || this.mode === "realtime");
        this.againUntil ??= this.timers.now() + 8_000;
        this.again = listening && this.againUntil - this.timers.now() >= 1_000;
        if (listening && !this.again) {
          // The window ran out on sounds alone: as with no speech, the board's mic is let go, not left open.
          this.turn = null;   // ended, not cut: nothing to report as a disconnect
          this.onClose();
          this.socket.close(1000, "no speech");
        }
        return;
      }
      this.againUntil = null;
      // "Take notes": the board records the meeting (it answers with notes start); nothing goes to HQ yet.
      if (note === undefined && tap === undefined && NOTES_START.test(words)) {
        this.send({ type: "notes", state: "start" });
        return;
      }
      if (tap === undefined && note === undefined) this.send({ type: "stt", text: words });
      this.send(emotion("thinking"));
      heavyTimer = this.timers.setTimeout(markHeavy, OVERWHELMED_MS);
      // An approval waiting in the room comes first: a new request would only queue behind it, the charm thinking for minutes.
      const asked = note !== undefined ? null : (this.pending ?? (await this.waiting().catch(() => [] as readonly CharmAsk[])).at(-1) ?? null);
      // A bare "yes, approved" with nothing waiting (it was settled, or the hub did not say in time) is never sent as a new message:
      // it would queue behind the room's turn and reach HQ long after, as if it were a request.
      if (asked === null && (tap !== undefined || isBareAnswer(words))) return await say(NOTHING_WAITING, NOTHING_WAITING);
      let events = (signal: AbortSignal) => this.hub.turn(words, signal);
      if (asked !== null) {
        this.pending = asked;
        const answer = matchAnswer(words, asked);
        if (answer === null) {
          const plan = planAsk(asked);
          if (plan.alert !== undefined) this.send(plan.alert);
          return await say(plan.line, plan.line);
        }
        this.pending = null;
        if (answer === "cancel") return await say("Okay, I left it.", "Okay, I left it.");
        events = (signal) => this.hub.answer(asked.requestId, answer, signal);
      }
      // While it works, the charm shows what on: "Checking your Mac…" over the thinking dot.
      const calling = (tool: string) => {
        calls += 1;
        if (calls >= OVERWHELMED_CALLS) markHeavy();
        const text = captionFor(tool);
        if (text !== null && !turn.signal.aborted) this.send({ type: "caption", text });
      };
      // When the model first answered, for the turn's trace: a slow first sentence is the model, or the tools before it.
      const timers = this.timers;
      const watched = async function* (signal: AbortSignal) {
        for await (const event of events(signal)) {
          if (event.kind === "engine") marks.model ??= timers.now();
          yield event;
        }
      };
      const reply = await followReply({ events: watched, signal: turn.signal, timers: this.timers, say, calling });
      marks.tools = calls;
      if (note !== undefined && !turn.signal.aborted && reply.end === "done") {
        const summary = noteSummary(reply.final ?? reply.said);
        this.send({ type: "notes", state: "saved", seconds: note.seconds, ...(summary !== "" ? { summary } : {}) });
        this.send(emotion("sparkle"));
      } else if (note === undefined && tap === undefined && !turn.signal.aborted && reply.end === "done" && reply.ask === null) {
        const heardMood = moodForWords(words);
        const hard = heavy || calls >= OVERWHELMED_CALLS || this.timers.now() - (marks.heard ?? marks.start) >= OVERWHELMED_MS;
        endMood = heardMood === "loving" ? "loving" : hard ? "sparkle" : heardMood;
      }
      // The voice failed: the face shows no conversation, so the answer goes up as an alert, or it would be missed.
      if (this.speaker.silent && !turn.signal.aborted && (reply.said ?? "").trim() !== "") {
        const said = reply.said!.trim();
        this.send({ type: "alert", status: "Could not speak", message: said.length > 160 ? `${said.slice(0, 157)}…` : said, emotion: "sad" });
      }
      // A reply that said something was starting, from a turn that started nothing: HQ is told to do it.
      if (reply.end === "done" && reply.acted === false && (reply.said ?? "").trim() !== "") void this.hub.followThrough?.(reply.said!).catch(this.report);
      if (reply.ask !== null && !turn.signal.aborted) {
        const plan = planAsk(reply.ask);
        if (plan.alert !== undefined) this.send(plan.alert);
        this.pending = plan.byVoice ? reply.ask : null;
        await say(plan.line, plan.line);
      }
      // Nothing was said: without speech that starts and stops, the board stays in its turn, deaf to its wake word.
      if (marks.sentence === undefined && !turn.signal.aborted && reply.end === "done") await say(OKAY, OKAY);
    } catch (error) {
      this.report(error);
      if (!turn.signal.aborted) {
        if (note !== undefined) this.send({ type: "notes", state: "failed", seconds: note.seconds });
        await say(APOLOGY, APOLOGY).catch((again: unknown) => {
          // Speech itself failed: the apology goes on screen, and the stop below ends the turn on the device.
          this.report(again);
          this.speaker.show(APOLOGY);
        });
      }
    } finally {
      this.timers.clearTimeout(alive);
      this.timers.clearTimeout(heavyTimer);
      // The last sentence plays out before the turn ends (a cut turn has already stopped it).
      if (this.turn === turn && !this.again && !turn.signal.aborted) await this.speaker.finish();
      this.timed(marks, tap !== undefined ? "a tap" : `${packets.length} packets`);
      if (this.turn === turn && this.again) {
        this.again = false;
        this.turn = null;
        this.listen(this.mode, Math.max(1_000, (this.againUntil ?? 0) - this.timers.now()));
      } else if (this.turn === turn) {
        this.turn = null;
        this.tapped = false;
        this.againUntil = null;
        this.wake = null;   // the next press may come without a wake word: an old one is not taken off its words
        this.speaker.stop();
        if (endMood !== null && !turn.signal.aborted) this.send(emotion(endMood));
        this.replied = marks.sentence !== undefined;   // only after something said is the next listen a follow-up
        this.recent = [];
        if (this.mode === "realtime" && !turn.signal.aborted) {
          // Realtime: the board listens on as its voice ends and says nothing of it, so the follow-up starts here.
          this.followUp = this.replied;
          this.listen(this.mode, 10_000);
          this.replied = false;
        } else this.toIdle();
        this.afterTurn();
      }
    }
  }

  /** What was said, or nothing for a sound the model doubts was speech in the follow-up window (logged with why). */
  private async heard(packets: readonly Uint8Array[], signal: AbortSignal): Promise<string> {
    const got = await this.voice.transcribe(oggFromPackets(packets, { frameMs: 60 }), AbortSignal.any([signal, AbortSignal.timeout(LIMITS.transcribeMs)]));
    const heard = typeof got === "string" ? { text: got } : got;
    const text = heard.text.trim();
    const doubted = (heard.noSpeech ?? 0) >= FOLLOW_UP_NO_SPEECH || (heard.logprob ?? 0) <= FOLLOW_UP_LOGPROB;
    if (!this.followUp || text === "" || !doubted) return text;
    this.trace(`let go of a sound heard as "${text.slice(0, 60)}" after a reply: no-speech ${heard.noSpeech ?? "-"}, log probability ${heard.logprob ?? "-"}`);
    return "";
  }

  private timed(marks: { start: number; heard?: number; model?: number; tools?: number; sentence?: number; voice?: number }, what: string): void {
    if (this.marks === marks) this.marks = null;
    const at = (mark: number | undefined) => (mark === undefined ? "-" : `${((mark - marks.start) / 1000).toFixed(1)}s`);
    this.trace(`turn (${what}): heard ${at(marks.heard)}, model ${at(marks.model)}${marks.tools ? ` (${marks.tools} tools)` : ""}, first sentence ${at(marks.sentence)}, voice ${at(marks.voice)}, done ${at(this.timers.now())}${this.pacingNote()}`);
  }

  /** The voice's pacing, when it went wrong: packets sent late (a busy hub) or the device run dry between sentences. */
  private pacingNote(): string {
    const { lateMs, gaps } = this.speaker.pacing;
    return lateMs >= 40 || gaps > 0 ? `, voice late ${lateMs} ms, gaps ${gaps}` : "";
  }

  /** Shows something on the device: an alert with news from while it was away. */
  notify(message: ServerMessage): void {
    if (this.state === "idle" && !this.fresh) this.send(message);
    else this.held.push(message);
  }

  /** Stops the turn under way, saying why in the log: a cut turn is otherwise silent on both ends. */
  /** Notes mode: what the board sends from here on is a meeting, kept and transcribed in chunks as it goes. */
  private startNotes(resume?: { readonly meeting: string; readonly part: number }): void {
    if (this.state === "notes") return;
    this.meeting = resume !== undefined ? { id: resume.meeting, n: resume.part } : { id: `m-${randomUUID()}`, n: 1 };
    const { socketMs, meetings } = this.options;
    if (socketMs !== undefined && meetings !== undefined) {
      this.rollover = this.timers.setTimeout(() => this.rolloverNotes(), Math.max(0, this.openedAt + socketMs - LIMITS.rolloverBeforeMs - this.timers.now()));
    }
    this.abort("notes started");   // the "take notes" turn, if it is still finishing
    this.state = "notes";
    this.endpointer = null;
    this.packets = [];
    this.disarm();   // a meeting takes as long as it takes
    this.notes = new NotesRecorder({
      transcribe: (ogg, signal) => this.voice.transcribe(ogg, signal),
      timers: this.timers,
      speech: speechDetector(() => this.meter?.level ?? null),
      report: (error) => this.report(error),
    });
    this.trace(resume !== undefined ? `notes part ${resume.part} started` : "notes started");
    const beat = () => {
      this.notesAlive = this.timers.setTimeout(() => {
        if (this.state !== "notes" || this.notes === null) return;
        this.send({ type: "notes", state: "live", seconds: this.notes.seconds });
        beat();
      }, LIMITS.nudgeMs);
    };
    beat();
  }

  /** The meeting is over: its transcript goes to HQ to be written up, and the charm says it is saved. */
  private stopNotes(): void {
    const notes = this.notes;
    if (this.state !== "notes" || notes === null) return;
    this.notes = null;
    this.timers.clearTimeout(this.notesAlive);
    this.timers.clearTimeout(this.rollover);
    this.trace(`notes stopped after ${notes.seconds} s`);
    this.send({ type: "caption", text: "Writing notes..." });
    void this.answer([], undefined, this.written(notes));
  }

  /** The socket ends soon (Vercel): this part is saved on the hub, and the board reconnects at once for the next. */
  private rolloverNotes(): void {
    this.rollover = null;
    const notes = this.notes;
    const meeting = this.meeting;
    const meetings = this.options.meetings;
    if (this.state !== "notes" || notes === null || meeting === null || meetings === undefined) return;
    this.notes = null;
    this.meeting = null;
    this.timers.clearTimeout(this.notesAlive);
    this.trace(`notes part ${meeting.n} ends after ${notes.seconds} s; the charm carries on`);
    this.send({ type: "notes", state: "continue", meeting: meeting.id, part: meeting.n + 1 });
    this.keep(
      notes
        .finish()
        .then((transcript) => meetings.save(meeting.id, { n: meeting.n, seconds: notes.seconds, transcript }))
        .catch(this.report),
    );
    this.onClose();
    this.socket.close(1000, "notes continue");
  }

  /** The whole meeting: the parts earlier connections kept, then this one's, and their length together. */
  private written(notes: NotesRecorder): { seconds: number; transcript: Promise<string> } {
    const meeting = this.meeting;
    this.meeting = null;
    const note = { seconds: notes.seconds, transcript: Promise.resolve("") };
    note.transcript = notes.finish().then(async (own) => {
      if (meeting === null || meeting.n <= 1 || this.options.meetings === undefined) return own;
      const earlier = await this.earlierParts(meeting.id, meeting.n);
      note.seconds += earlier.reduce((sum, part) => sum + part.seconds, 0);
      return [...earlier.map((part) => part.transcript), own].filter((text) => text.trim() !== "").join(" ");
    });
    return note;
  }

  /** Parts 1 to n-1, waiting a while for any still being saved by the connection before; what came, if not all. */
  private async earlierParts(meeting: string, n: number) {
    const until = this.timers.now() + LIMITS.partsWaitMs;
    for (;;) {
      const parts = (await this.options.meetings!.parts(meeting).catch((error: unknown) => (this.report(error), []))).filter((part) => part.n < n);
      if (parts.length >= n - 1) return parts;
      if (this.timers.now() >= until) {
        this.report(new Error(`Meeting ${meeting}: ${parts.length} of ${n - 1} earlier parts arrived.`));
        return parts;
      }
      await this.timers.sleep(2_000);
    }
  }

  /** Work that must outlive the socket (a meeting's write-up): kept alive where the home ends a function with it. */
  private keep(work: Promise<unknown>): void {
    this.options.keep?.(work);
  }

  private abort(why: string): void {
    const turn = this.turn;
    if (turn === null) return;
    this.report(new Error(`Turn cut while ${this.state}: ${why}.`));
    this.turn = null;
    // A cut tap's turn never reaches its own reset: left set, every press after it would be ignored.
    this.tapped = false;
    this.againUntil = null;
    turn.abort();
    this.speaker.stop();
    this.toIdle();
  }

  private toIdle(): void {
    if (this.state === "closed") return;
    this.state = "idle";
    this.arm(LIMITS.idleMs, "idle");
    if (!this.fresh) for (const message of this.held.splice(0)) this.send(message);
  }

  private arm(ms: number, reason: string): void {
    this.disarm();
    this.timer = this.timers.setTimeout(() => {
      this.trace(`closing: ${reason}`);
      this.onClose();
      this.socket.close(1000, reason);
    }, ms);
  }

  private disarm(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private send(message: ServerMessage): void {
    if (this.marks !== null && message.type === "tts" && message.state === "sentence_start") this.marks.voice ??= this.timers.now();
    // When the board is told speech is over: a board left "speaking" shows whether it was ever sent.
    if (message.type === "tts" && message.state === "stop") this.trace(`speech stop sent (${this.state})`);
    if (this.state !== "closed") this.socket.sendText(encodeServerMessage(message, this.sessionId));
  }
}
